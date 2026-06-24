#!/usr/bin/env node
// scripts/migrate-redis-format.mjs
// ─────────────────────────────────────────────────────────────────────────────
// 一次性 Redis 旧格式 → 新格式迁移脚本（存活+别名子系统重构，阶段2/3/4/5）。
//
// 用途
//   intercom 的存活（liveness）+ 别名（alias）子系统经历一次 schema 重构（重构
//   阶段1-7，commit 7529415→5263c5d，关键 schema 变更在 2/3/4/5）。重构前已部署
//   并写过 Redis 的实例，其旧格式数据**新代码读不对、且旧键成永久孤儿**：
//     · 旧 self 的 beat_ts 字段 / state 字段 → 新代码读 :beat 子键、不认 state；
//     · 独立 session:status:<sid> 键 → 新代码只读 self 内 status_text/status_ts，
//       旧键永不被读 → 孤儿；
//     · 分散 alias:<名> 键 → 新代码只读单 HASH `aliases`，旧键永不被读 → 孤儿；
//     · 旧锁记录只有 holder_alias（裸别名）→ 新代码按 holder_sid 判存活/回收，
//       缺 holder_sid 的锁存活判定失准。
//   本脚本把这些旧格式数据**就地转成新格式**，并删除转换后成孤儿的旧键。
//
// 何时需要跑
//   仅当一个实例的 Redis 数据是「重构前」写入、要升级到「重构后」代码时，一次性
//   手动跑一次。全新部署 / 数据已是新格式 → 跑了也安全（识别新格式并跳过，无副作用）。
//
// 幂等性
//   可重复运行，不重复破坏：
//     · self 的 beat_ts 已抽进 :beat 子键 / 子键已存在 → 跳过该 self 的 beat 抽取；
//     · self 已无 state、已有 version、已合并 status → 视为已迁移，无字段改动；
//     · 旧 status / alias 键已删 → SCAN 扫不到 → 自然跳过；
//     · aliases HASH 已有该 field → HSETNX no-op、不覆盖（旧分散键仍删以清孤儿）；
//     · 锁已有 holder_sid → 跳过。
//   再次运行报告全 0 转换（除非有新的旧格式残留）。
//
// dry-run / apply
//   默认 **dry-run**：只 SCAN + 统计 + 打印「将要做什么」，绝不写 Redis。
//   带 `--apply` 才真正改数据。两种模式都打印各键族的转换/删除计数报告。
//   用法：
//     <runtime> scripts/migrate-redis-format.mjs            # dry-run（默认，只看）
//     <runtime> scripts/migrate-redis-format.mjs --apply    # 真迁移
//
// 作用域
//   只动当前 redisPrefix()（namespace）下的键，全程用 SCAN（MATCH <prefix>...），
//   绝不 KEYS / 绝不 flushDb / 绝不跨 namespace。namespace 由 conn.mjs 的作用域逻辑
//   决定（CLAUDE_PLUGIN_OPTION_INTERCOM_NAMESPACE / 仓库根提交哈希 / worktree / local）。
//
// 健壮
//   每条记录 try/catch，畸形 JSON 跳过并计数，单条失败不中断整体。
//
// ── 旧 → 新 schema（git 实证，附 commit）──────────────────────────────────────
//   self  `session:self:<sid>`
//     旧 {alias, session_id, ts, state:'active', beat_ts}（beat_ts 是字段）
//     新 {alias, version, session_id, ts, status_text?, status_ts?}
//        + 独立子键 `session:self:<sid>:beat`（裸服务端 epoch-ms 数值）
//     迁移：beat_ts 值 → :beat 子键；删 beat_ts、删 state；补 version=1；
//          合并对应旧 status 键的 text/ts → status_text/status_ts。
//     来源：阶段2 8dccec3（beat 拆子键）、阶段3 3fea64d（status 并入）、
//          阶段4 8904645（self 加 version）、阶段6 89d8f0f（删 state 死字段）。
//   status `session:status:<sid>`
//     旧 独立键 {alias, text, ts}
//     新 并入 self 的 status_text(=text)/status_ts(=ts)，独立键删除。
//     来源：阶段3 3fea64d。
//   alias  `alias:<别名名>`（分散，一别名一键）
//     旧 {alias_claim:<别名名>, sid, claimed_ts, lease}
//     新 单 HASH `aliases`，field=别名名 → {version:1, sid, claimed_ts}（version 取代 lease）
//     迁移：HSETNX aliases <名> {version:1, sid, claimed_ts}；删旧 alias:<名> 键。
//     来源：阶段4 8904645。
//   lock   `lock:<id>`
//     旧 {resource, ns, holder_alias, acquired_ts, ttl_s, lease, note?}
//     新 +holder_sid（身份）。holder_alias 保留作展示快照。
//     迁移：旧 holder_alias → 经迁移后的 aliases HASH / self 反查 sid；
//          查到 → 写 holder_sid；查不到（持有者已死/无映射，holder 不可寻址）→ 删该 lock 键。
//     来源：阶段5 93f6d96。
//   cont   `session:cont:<sid>`：不变，不动。
// ─────────────────────────────────────────────────────────────────────────────

import { getRedisClient, redisPrefix } from '../lib/storage/redis/conn.mjs'

// SCAN 批大小（与 session.mjs/conn.mjs 的 listFresh/flush 一致量级）。
const SCAN_COUNT = 200

// 安全 JSON.parse：失败返回 undefined（调用方按「畸形」计数并跳过）。
function safeParse(s) {
  try { return JSON.parse(s) } catch { return undefined }
}

// SCAN 收集匹配 `<prefix><suffixGlob>` 的全部键（绝不 KEYS）。
async function scanKeys(c, prefix, suffixGlob) {
  const keys = []
  for await (const k of c.scanIterator({ MATCH: `${prefix}${suffixGlob}`, COUNT: SCAN_COUNT })) {
    keys.push(k)
  }
  return keys
}

// 从 `<prefix>session:self:*` 命中的全键里，按结构化分区（对齐 session.mjs 的
// selfSidFromKey）剔除 :beat 子键，只留纯 self 主键并返回其 sid。
// 余串（剥前缀 + 'session:self:' 段后）含冒号 ⟺ 非 self 主键（如 `<sid>:beat`）。
function selfSidFromFullKey(fullKey, selfPrefix) {
  const rest = fullKey.slice(selfPrefix.length)
  return rest.includes(':') ? null : rest
}

// 别名 → sid 反查：先查迁移后的 aliases HASH（新权威），再回落 self 主记录的 alias
// 字段（迁移过程中两者都可能是来源）。查不到 → null。
async function resolveSidForAlias(c, prefix, alias, aliasesField, selfAliasIndex) {
  if (!alias) return null
  // 1) 迁移后的 aliases HASH（field=别名名）。
  const fromHash = aliasesField.get(alias)
  if (fromHash != null) return fromHash
  // 2) 已落 Redis 的 aliases HASH（脚本可能被部分跑过 / 别人已迁）。
  try {
    const s = await c.hGet(`${prefix}aliases`, alias)
    if (s != null) {
      const rec = safeParse(s)
      if (rec && rec.sid) return rec.sid
    }
  } catch { /* HASH 不存在 / 读失败 → 回落 self 反查 */ }
  // 3) self 主记录的 alias 字段反查。
  return selfAliasIndex.get(alias) ?? null
}

// 主迁移流程。返回各键族计数报告。
export async function migrate({ apply = false } = {}) {
  const c = await getRedisClient()
  const prefix = redisPrefix()
  const selfPrefix = `${prefix}session:self:`
  const statusPrefix = `${prefix}session:status:`
  const aliasPrefix = `${prefix}alias:`
  const lockPrefix = `${prefix}lock:`
  const aliasesKey = `${prefix}aliases`

  const report = {
    apply,
    prefix,
    self: { scanned: 0, malformed: 0, beatExtracted: 0, stateRemoved: 0, versionAdded: 0, statusMerged: 0, alreadyNew: 0 },
    status: { scanned: 0, malformed: 0, mergedAndDeleted: 0, orphanDeleted: 0 },
    alias: { scanned: 0, malformed: 0, migratedToHash: 0, hashFieldExisted: 0, oldKeyDeleted: 0 },
    lock: { scanned: 0, malformed: 0, sidResolved: 0, alreadyHadSid: 0, invalidDeleted: 0 },
  }

  // selfAliasIndex: alias → sid（self 主记录 alias 字段，供锁 holder 反查回落）。
  const selfAliasIndex = new Map()
  // aliasesField: alias → sid（本次迁移写进 aliases HASH 的，供锁反查首选权威）。
  const aliasesField = new Map()

  // ── 第 1 族：status（先于 self，使 self 迁移时能合并 status，再删旧 status 键）──
  // statusBySid: sid → { text, ts }（供 self 迁移合并）。
  const statusBySid = new Map()
  // 收集 status 键（注意 statusPrefix 与 selfPrefix 互不前缀包含 → SCAN 物理隔离）。
  for (const fullKey of await scanKeys(c, statusPrefix, '*')) {
    report.status.scanned++
    const sid = fullKey.slice(statusPrefix.length)
    let raw
    try { raw = await c.get(fullKey) } catch { continue }
    if (raw == null) continue
    const obj = safeParse(raw)
    if (!obj) { report.status.malformed++; continue }
    // 旧 status = {alias, text, ts}。text/ts 缺省按空/无处理。
    statusBySid.set(sid, { text: obj.text ?? '', ts: obj.ts ?? '', fullKey })
  }

  // ── 第 2 族:self ──
  // SCAN session:self:* 同时命中 self 主键与 :beat 子键 → 结构化分区剔除子键。
  const selfFullKeys = await scanKeys(c, selfPrefix, '*')
  for (const fullKey of selfFullKeys) {
    const sid = selfSidFromFullKey(fullKey, selfPrefix)
    if (sid === null) continue // :beat 子键（或其它含冒号余串），非 self 主键，跳过
    report.self.scanned++
    let raw
    try { raw = await c.get(fullKey) } catch { continue }
    if (raw == null) continue
    const obj = safeParse(raw)
    if (!obj) { report.self.malformed++; continue }

    // 建 alias→sid 索引（供锁 holder 反查回落）；无论是否需改都建。
    if (obj.alias) selfAliasIndex.set(obj.alias, sid)

    const beatKey = `${fullKey}:beat`
    let changed = false

    // (a) beat_ts 字段 → :beat 子键（幂等：子键已存在则不覆盖、只删字段）。
    if (Object.prototype.hasOwnProperty.call(obj, 'beat_ts')) {
      const beatVal = obj.beat_ts
      let beatExists = false
      try { beatExists = (await c.exists(beatKey)) === 1 } catch { beatExists = false }
      if (!beatExists && beatVal != null && Number.isFinite(Number(beatVal))) {
        if (apply) {
          try { await c.set(beatKey, String(Number(beatVal))) } catch { /* 单条失败不中断 */ }
        }
        report.self.beatExtracted++
      }
      delete obj.beat_ts
      changed = true
    }

    // (b) 删 state 死字段（阶段6）。
    if (Object.prototype.hasOwnProperty.call(obj, 'state')) {
      delete obj.state
      report.self.stateRemoved++
      changed = true
    }

    // (c) 补 version（阶段4；与别名迁移一致设 1）。仅当缺失时补，不覆盖已有值。
    if (obj.version == null) {
      obj.version = 1
      report.self.versionAdded++
      changed = true
    }

    // (d) 合并旧 status 键 → status_text/status_ts（仅当 self 尚无 status 字段且有旧 status）。
    const st = statusBySid.get(sid)
    if (st && obj.status_ts == null) {
      obj.status_text = st.text
      obj.status_ts = st.ts
      report.self.statusMerged++
      changed = true
    }

    if (!changed) { report.self.alreadyNew++; continue }
    if (apply) {
      try { await c.set(fullKey, JSON.stringify(obj)) } catch { /* 单条失败不中断 */ }
    }
  }

  // ── 第 3 族:删旧 status 键（合并进 self 后成孤儿）──
  // 已被 self 合并的 → mergedAndDeleted；无对应 self 的 → orphanDeleted（无宿主，本就无用）。
  for (const [sid, st] of statusBySid) {
    const hasSelf = selfFullKeys.some((k) => selfSidFromFullKey(k, selfPrefix) === sid)
    if (apply) {
      try { await c.del(st.fullKey) } catch { /* 单条失败不中断 */ }
    }
    if (hasSelf) report.status.mergedAndDeleted++
    else report.status.orphanDeleted++
  }

  // ── 第 4 族:alias 分散键 → aliases HASH ──
  for (const fullKey of await scanKeys(c, aliasPrefix, '*')) {
    report.alias.scanned++
    const name = fullKey.slice(aliasPrefix.length)
    let raw
    try { raw = await c.get(fullKey) } catch { continue }
    if (raw == null) continue
    const obj = safeParse(raw)
    if (!obj) { report.alias.malformed++; continue }
    // 旧 = {alias_claim, sid, claimed_ts, lease}。新 field 值 = {version:1, sid, claimed_ts}。
    const sid = obj.sid
    const claimedTs = obj.claimed_ts ?? ''
    if (!sid) { report.alias.malformed++; continue } // 无 sid 的认领记录无意义，按畸形计（不写 HASH）
    const newRec = JSON.stringify({ version: 1, sid, claimed_ts: claimedTs })
    let fieldExisted = false
    if (apply) {
      try {
        const r = await c.hSetNX(aliasesKey, name, newRec)
        fieldExisted = !(r === true || r === 1) // HSETNX 返回 0/false ⟺ field 已存在
      } catch { /* 写 HASH 失败 → 不删旧键（留待重跑），不计 migrated */ continue }
    }
    // dry-run 下也要预判 field 是否已存在（供反查权威 + 报告准确）。
    if (!apply) {
      try {
        const exists = await c.hExists(aliasesKey, name)
        fieldExisted = exists === true || exists === 1
      } catch { fieldExisted = false }
    }
    if (fieldExisted) report.alias.hashFieldExisted++
    else report.alias.migratedToHash++
    // 记入反查权威：迁移后 aliases HASH 该 field 的**权威** sid。
    // field 本就已存在时（半迁移残留 / 已被新会话重认领），HASH 里的 sid 才权威——读它，
    // 别用旧分散键的 sid（否则 lock 反查可能落一个过时 sid）。dry-run 下 HASH 未改、读到的同为现状。
    let authoritativeSid = sid
    if (fieldExisted) {
      try { const cur = safeParse(await c.hGet(aliasesKey, name)); if (cur?.sid) authoritativeSid = cur.sid } catch { /* 读不到 → 退回旧 sid */ }
    }
    aliasesField.set(name, authoritativeSid)
    // 删旧分散键（转换后成孤儿，新代码永不读它）。
    if (apply) {
      try { await c.del(fullKey); report.alias.oldKeyDeleted++ } catch { /* 单条失败不中断 */ }
    } else {
      report.alias.oldKeyDeleted++ // dry-run 计入「将删」
    }
  }

  // ── 第 5 族:lock holder_alias → holder_sid ──
  for (const fullKey of await scanKeys(c, lockPrefix, '*')) {
    report.lock.scanned++
    let raw
    try { raw = await c.get(fullKey) } catch { continue }
    if (raw == null) continue
    const obj = safeParse(raw)
    if (!obj) { report.lock.malformed++; continue }
    // 已有 holder_sid → 已迁移，跳过（幂等）。
    if (typeof obj.holder_sid === 'string' && obj.holder_sid) {
      report.lock.alreadyHadSid++
      continue
    }
    // 旧锁只有 holder_alias（裸别名）→ 反查 sid。
    const sid = await resolveSidForAlias(c, prefix, obj.holder_alias, aliasesField, selfAliasIndex)
    if (sid) {
      if (apply) {
        obj.holder_sid = sid
        try { await c.set(fullKey, JSON.stringify(obj)) } catch { /* 单条失败不中断 */ }
      }
      report.lock.sidResolved++
    } else {
      // holder 别名查不到 sid（持有者已死/无映射 → holder 不可寻址）→ 锁已失效，删除回收。
      if (apply) {
        try { await c.del(fullKey) } catch { /* 单条失败不中断 */ }
      }
      report.lock.invalidDeleted++
    }
  }

  return report
}

// 打印人类可读报告。
function printReport(report) {
  const mode = report.apply ? 'APPLY（已写入）' : 'DRY-RUN（仅预览，未改动）'
  const lines = [
    `── Redis 旧→新格式迁移报告 ──`,
    `模式: ${mode}`,
    `作用域 namespace 前缀: ${report.prefix}`,
    ``,
    `self  session:self:<sid>`,
    `  扫描 ${report.self.scanned} | 畸形跳过 ${report.self.malformed} | beat 抽取→子键 ${report.self.beatExtracted}`,
    `  删 state ${report.self.stateRemoved} | 补 version ${report.self.versionAdded} | 合并 status ${report.self.statusMerged} | 已是新格式 ${report.self.alreadyNew}`,
    ``,
    `status session:status:<sid>（旧独立键，迁移后删除）`,
    `  扫描 ${report.status.scanned} | 畸形 ${report.status.malformed} | 合并进 self 并删 ${report.status.mergedAndDeleted} | 无宿主孤儿删 ${report.status.orphanDeleted}`,
    ``,
    `alias  alias:<名> → HASH aliases`,
    `  扫描 ${report.alias.scanned} | 畸形 ${report.alias.malformed} | 迁入 HASH ${report.alias.migratedToHash} | HASH 已有该 field ${report.alias.hashFieldExisted} | 删旧分散键 ${report.alias.oldKeyDeleted}`,
    ``,
    `lock   lock:<id>`,
    `  扫描 ${report.lock.scanned} | 畸形 ${report.lock.malformed} | 反查到 sid ${report.lock.sidResolved} | 已有 sid ${report.lock.alreadyHadSid} | holder 不可寻址→删 ${report.lock.invalidDeleted}`,
    ``,
  ]
  if (!report.apply) {
    lines.push(`提示: 以上为预览。确认无误后加 --apply 真正执行迁移。`)
  } else {
    lines.push(`迁移完成。可重复运行本脚本（幂等）核验残留。`)
  }
  console.log(lines.join('\n'))
}

// CLI 入口：仅当作为脚本直接运行时执行（被 import 作测试时不触发）。
const isMain = (() => {
  try {
    const invoked = process.argv[1] ? new URL(`file://${process.argv[1]}`).href : ''
    return import.meta.url === invoked || (process.argv[1] || '').endsWith('migrate-redis-format.mjs')
  } catch { return false }
})()

if (isMain) {
  const apply = process.argv.includes('--apply')
  try {
    const report = await migrate({ apply })
    printReport(report)
    process.exit(0)
  } catch (e) {
    console.error(`迁移失败（Redis 不可达或致命错误）: ${e?.message ?? e}`)
    process.exit(1)
  }
}
