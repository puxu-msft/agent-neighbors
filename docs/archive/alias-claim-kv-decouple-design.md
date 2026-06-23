# 别名认领与锁子系统解耦 — 长远最优设计

> ⚠️ **已归档·时点快照(仅供溯源)。** 本文定了「把别名认领从 LockStore 键空间解耦、独立键空间 + 经原子 NX/casDelete 原语 + gcAliasClaims lease 守卫兜底回收」。
> **现状:核心意图已实现、但落地端口形态被取代**——解耦本身已合入(别名认领独立键空间 `alias:<alias>`、由独立 `gcAliasClaims` 经 lease 守卫回收、不再寄生 LockStore,见 [`ARCHITECTURE.md`](../ARCHITECTURE.md) §5/§11)。但本文「§0/§1:把原语扩进 **KVStore 端口**、不抽新端口(YAGNI)」这一决策**在其后的 6 端口存储重构里被反转**——别名认领最终落为**独立的 `AliasStore` 端口**(`claim/read/sidForAlias/release/listClaims`,内部经 kvbase NX/casDelete),而原 `KvStore` 整体降为内部 `kvbase` 基座、不再是公开端口。FS 后端(本文 §1/§3/§4 的 `createJsonExclusive`/`captureUnlink`/`.claims/` 目录等)亦已随 Redis 单后端收口整体删除。当前实现以 ARCHITECTURE 为准,演进史见 [CHANGELOG](../../CHANGELOG.md)。
> 本文含的已被取代命名/机制:`KVStore`/`getKvStore` 作公开端口、`keys.mjs`/`kvKey`(已删)、FS `.claims/` 目录与 `createJsonExclusive`/`captureUnlink`、键 `kv:alias:<alias>`(现 `alias:<alias>`)。

> 状态:设计稿(2026-06-17)。前提:**不计迁移代价**,以长远结构最优为唯一目标。
> 背景见 reviewer 建议与现状分析:alias-claim 当前寄生 LockStore 键空间,靠 `isLockRec` + Lua type-guard 双重跳过。

## 0. 核心洞察

LockStore 与 alias-claim 在**底层原语**上完全同构,二者共享同一组操作:

| 底层原语 | LockStore | alias-claim 用到 |
|---|---|---|
| 原子「缺失即建」(NX) | `tryCreate` | ✅ |
| 读 | `read` | ✅ |
| lease 守卫条件删除 | `steal` / `remove` | ✅(steal 偷死者 / remove 释放自己) |
| 列举键空间 | `list` | alias-claim **模块** ❌(按确定 key 操作);但 **gc 兜底回收需要**(见 §4,扫孤儿认领) |
| 资源重叠 / 订阅 / 原子获取 | `conflict` / `subscribe` / `acquireExclusive` | ❌ |

alias-claim 只用 LockStore 的**最低层子集**(NX-create / read / 守卫删除),不碰任何「锁专属」上层。今天的耦合本质是:这组通用底层原语**只在 LockStore 端口上公开**,于是 alias-claim 被迫借住 lock 键空间,代价是 shape-guard 横切。

~~**长远最优 = 把这组通用原语提升为 KVStore 端口的一等成员**,让 alias-claim 作为独立键空间的 KV 消费者,与锁物理隔离。~~（现:解耦如愿,但落地为**独立 `AliasStore` 端口**而非「扩 KVStore」——`KvStore` 反而降为内部 `kvbase` 基座,见 §5 反转说明与 ARCHITECTURE §5）

### 为何归属 KVStore 端口,而非新抽一个 `ClaimStore` 端口

强信号指向「扩 KV」而非「抽新端口」:

1. **gc 已是 KV 消费者**:[gc.mjs:73](../../plugins/intercom/lib/gc.mjs#L73) 已用 `kv.delete({ns:'status', id:alias})` 做按别名清理。别名认领是又一条 per-alias 记录,与 `status` ns 同构。
2. **KVStore 本就是「带原子条件操作的 JSON KV」**,不是纯「最后写赢」——它已有 `casNumber`/`patch`/`incr` 这套原子 RMW 家族。`createIfAbsent`(条件建)与 `casDelete`(条件删)是同一家族的自然成员,语义不违和。
3. **避免引入第三个端口概念**(YAGNI)。LockStore 因 `acquireExclusive` 的不可分解原子性必须独立存在(见 §5);再为 alias-claim 立一个端口是过度抽象。

## 1. KVStore 端口新增两个原子原语

### `createIfAbsent(key, rec) → boolean`
「key 存在 → 返回 false 不覆盖;不存在 → 写入返回 true」。
- **FS**:复用既有 `createJsonExclusive`([store.mjs:50](../../plugins/intercom/lib/store.mjs#L50),`flag:'wx'` = O_EXCL,内核级跨进程原子)。
- **Redis**:`SET key JSON NX`。
- 直接平移自 LockStore `tryCreate` 的两后端实现。

### `casDelete(key, field, expect) → boolean`
**独立 CAS-delete 契约**(不是 steal/remove 的逐字平移,而是二者的提纯):
- key 不存在 → `false`(不删)。**取 remove 的「缺失早退」语义**([fs/lock.mjs:34-39](../../plugins/intercom/lib/storage/fs/lock.mjs#L34) / [REMOVE_LUA](../../plugins/intercom/lib/storage/redis/lock.mjs#L23)),**非** steal 的「缺失贯穿至 DEL」——否则违反「缺失→false」契约。
- key 存在但 `key[field] !== expect` → `false`(不删)。
- key 存在且匹配 → 删,返回 `true`。

**统一覆盖** alias-claim 的 steal(偷死者)与 remove(释放自己)两个场景——二者都是「lease 匹配才删」,且都不依赖 steal 的缺失贯穿行为(缺失即无可删,no-op 正确)。
- **FS**:`withKeyLock(进程内串行) → read 验 field → captureUnlink 式删`。删除机制借 LockStore `steal` 的 `captureUnlink`([fs/lock.mjs:12-17](../../plugins/intercom/lib/storage/fs/lock.mjs#L12));缺失语义取 `remove`。
- **Redis**:单段 Lua `GET → 无则 return false → cjson 比对 field → DEL`。结构同 `REMOVE_LUA`(缺失早退),非 `STEAL_LUA`。

**保证等级 = 与今天 alias-claim 跑的 steal 完全相同,无退化**:
- FS:read→captureUnlink 之间 TOCTOU 窗口 → **advisory**。`captureUnlink` 对 field **盲**(检查在 rename 之前完成),跨进程仍可在窗口内删到新一代——这与今天 FS `steal` 逐字相同(FS `steal` 同样是 read-验-lease 后 lease-盲 captureUnlink)。
- **`withKeyLock` 仅进程内**(mutex.mjs 是 per-process Map),**不提供跨进程保证**;跨进程原子性全靠 `captureUnlink` 的 `renameSync`(并发偷者仅一个 rename 成功)。它比今天 FS `steal`(无 mutex)**多了进程内串行**(严格更强,不更弱)。
- Redis 单段 Lua → **强原子**,与今天 `STEAL_LUA` 同级。

> casDelete 用 `field` 泛化而非硬编码 `lease`,是为让原语对 gc 复用(gc 用 `field='sid'` 守卫,见 §3)。`casNumber` 名字误导(实际 FS `!==` / Redis cjson 比对都是字段无关的值比较),但它只能 SET 不能 DELETE,故不可顶替——必须新增 casDelete。

## 2. 独立键空间 `ns:alias`

- `keys.mjs`:`NS` 增 `alias: 'alias'`;`kvKey('alias', <alias>)` 合法化。
- `paths.mjs`:新增 `aliasClaimFile(alias) = intercomDir()/.claims/<alias>.json`、`aliasClaimDir()`(供 gc list)。
- `fs/kv.mjs`:`fileFor` 增 `case 'alias'`;`dirFor` 增 `'alias'`(供 `list`)。
- `redis/kv.mjs`:键自然为 `${prefix}kv:alias:<alias>`,`list('alias')` 走既有 scan,无需改动。

物理隔离后,别名认领**永不出现在 lock 键空间** → shape-guard 不再因别名而存在(见 §4)。

## 3. alias-claim.mjs 改写(LockStore → KVStore)

逐方法平移,**业务逻辑零改动**:

| 现状(LockStore) | 改为(KVStore) |
|---|---|
| `getLockStore()` | `getKvStore()` |
| `aliasClaimKey(alias)` = `alias-<alias>` | `kvKey('alias', alias)` |
| `store.tryCreate(key, rec)` | `store.createIfAbsent(key, rec)` |
| `store.read(key)` | `store.get(key)` |
| `store.steal(key, cur.lease)` | `store.casDelete(key, 'lease', cur.lease)` |
| `store.remove(key, cur.lease)` | `store.casDelete(key, 'lease', cur.lease)` |

- `isClaimReclaimable`([alias-claim.mjs:18-22](../../plugins/intercom/lib/alias-claim.mjs#L18))**原样照搬**——它本就只依赖 `claimed_ts` + `aliveState`,零锁语义。
- `CLAIM_GRACE_MS` 启动宽限不变。
- 自愈回收的 ABA 竞态(两 racer 同判 DEAD)由 `casDelete` 的 `field='lease'` 守卫继续挡住,与今天 steal 同等。
- alias-claim **不再 import** `storage/index.getLockStore` 与任何锁模块。

## 4. 补上别名认领的 gc 回收路径(修现状泄漏)

**现状缺口**:`releaseAlias` 无生产调用方(仅测试),死会话的别名认领键纯靠「下次有人认领同名时顺手偷」自愈;无人再认领则**永久残留**。物理隔离后更显眼(独立 `.claims/` 目录会堆死键)。

**必须用 list 扫描,不能只迭代 session 记录**。关键反例:`on-session-start.mjs` **先认领**(L20/23 `claimAlias`/`pickAndClaimAlias`)**后 `writeSelf`**(L31)。二者之间崩溃 → 别名认领键已建、但 `self` 记录从未写 → `LivenessStore.listFresh()` 永不产出该 sid → **任何「迭代 session 记录」的 gc 都够不到这个孤儿认领**。同理:`self` 记录被上一轮 gc 删后,其残留认领键也再不会被 session 迭代访问。**只有 `kv.list('alias')` 全量扫描能兜住。**

**方案**:新增独立 `gcAliasClaims()`,**复用自愈回收的同一条判定+删除路径**(非新发明 sid 守卫):

```js
// gc 兜底回收死别名认领。复用 alias-claim 的 isClaimReclaimable + lease 守卫删除,
// 与自愈回收逐字同级(FS advisory / Redis 强原子),不引入新守卫语义。
export async function gcAliasClaims(now = Date.now()) {
  const kv = getKvStore()
  for (const { id: alias, obj } of await kv.list('alias')) {  // 注意 list 返回 {id,obj} 包装
    if (await isClaimReclaimable(obj, alias, now)) {           // DEAD + 超 CLAIM_GRACE_MS
      try { await kv.casDelete({ ns: 'alias', id: alias }, 'lease', obj.lease) } catch {}
    }
  }
}
```

- **用 `field='lease'`(非 sid),与自愈回收同一守卫** → 保证等级与 §1 自愈 steal **逐字相同**(不再有「天然防复用」这种被 §对抗复审打掉的 FS 绝对化措辞;FS 是 advisory,Redis 强原子)。
- **`isClaimReclaimable` 单一真源**:从 alias-claim.mjs 导出复用,gc 与自愈用同一函数,杜绝判定漂移。
- **够到孤儿**:list 驱动,与是否存在 session 记录无关 → 修掉 crash-after-claim-before-writeSelf 与 self-已删 两类泄漏。
- **幂等 + 并发安全**:已被偷/已复用(lease 变) → casDelete no-op;CLAIM_GRACE_MS 保护新认领(含尚未 writeSelf 的)60s 不被回收。
- 自愈回收(alias-claim 内偷死者)**保留**作快路径;`gcAliasClaims` 是 list 兜底。接线:`on-session-start.mjs` 在 `gc()` 后增 `await gcAliasClaims()`(或并入 `gc()` 编排)。

## 5. LockStore 保持独立(明确否决的过度抽象)

**不**把 LockStore 重构为「建在 KV 原语之上」:
- `acquireExclusive` 的核心价值是**不可分解的单段原子**(scan + 偷可回收 + 残留重叠即中止 + NX 建己 一次提交,[redis/lock.mjs:70-124](../../plugins/intercom/lib/storage/redis/lock.mjs#L70))。用逐方法 KV 原语拼它会丢原子性 → 退化为 P6 之前的 in-process mutex + verify-min。
- LockStore 的 `tryCreate`/`steal`/`remove` 与 KV 的 `createIfAbsent`/`casDelete` 同构,但**各属其端口、各自两后端已测**。为 DRY 强行合并会引入跨端口耦合,收益不抵风险。
- 共享的只是**实现层 helper**(`createJsonExclusive` 等),那本来就共享。

## 6. shape-guard:保留为纯防御,仅收紧注释(对 reviewer 「删掉」的修正)

别名认领离开 lock 键空间后,`isLockRec`([locks.mjs:19](../../plugins/intercom/lib/locks.mjs#L19))与 Lua type-guard([redis/lock.mjs:105](../../plugins/intercom/lib/storage/redis/lock.mjs#L105))失去「跳过别名认领」这一理由,但**不删**:
- 二者注释自陈还防「半写 / 外部写 / 畸形项」。保留一个 `typeof rec.resource === 'string'` 是廉价防御。
- 删它等于赌「lock 键空间永不出现非锁记录」这个全局不变量——不值得为省一个 typeof。
- **动作**:更新注释去掉「别名认领」措辞,保留结构守卫;Lua parity 测试不变。

> 这是与 reviewer 的唯一实质分歧:reviewer 说「删掉双重跳过、扫描路径变纯」;本设计认为解耦移除的是守卫**唯一非防御性的理由**,残留 shape-check 应保留为可选硬化。净简化真实但小于「整块删」。

## 7. 迁移(不计代价前提)

别名认领是**易逝态**(随会话死亡回收),非持久数据。直接弃旧 `alias-<alias>` lock 键:
- 新代码不再读旧键;旧键被 `isLockRec` 过滤、不污染锁逻辑;一次性 sweep 或自然无视即可。
- **无需**双读兼容层。
- 顺序约束:§6 保留了 shape-guard,故即便旧键残留也安全——无「先排空才能删守卫」的耦合(因为本就不删守卫)。

## 8. 波及面清单

1. `keys.mjs`:`NS += alias`;`kvKey` 接受(供 fs/kv `fileFor`/`dirFor` 与 alias-claim;gc 沿用现有「裸对象字面量绕过 kvKey」风格,畸形 id 落到 `assertAlias` 抛错被 `try/catch` 吞)。
2. `paths.mjs`:`aliasClaimFile` / `aliasClaimDir`。
3. `fs/kv.mjs`:`fileFor` 增 `alias`;**`dirFor` 增 `case 'alias'`**(否则 `list('alias')` 抛错被吞、孤儿扫描静默失效);实现 `createIfAbsent`、`casDelete`。
4. `redis/kv.mjs`:实现 `createIfAbsent`(SET NX)、`casDelete`(Lua,缺失早退)。
5. `alias-claim.mjs`:改走 KvStore(§3);移除锁 import;**导出 `isClaimReclaimable`** 供 gc 复用(单一真源)。
6. `gc.mjs`:新增 `gcAliasClaims()`(§4,`kv.list('alias')` 兜底回收;注意 `list` 返回 `{id,obj}` 包装,读 `obj.lease` 非 `lease`)。
7. `on-session-start.mjs`:`gc()` 后增 `await gcAliasClaims()`。
8. `locks.mjs` + `redis/lock.mjs`:收紧 shape-guard 注释(§6),逻辑不变。
9. KV contract 测试:新增 `createIfAbsent`/`casDelete` 两后端用例(含缺失→false、ABA、并发、跨进程 advisory-vs-strong)。
10. `alias-claim.test.mjs`:改走 KvStore;**核查**现有断言不依赖 `alias-<alias>` lock-key 格式或经 LockStore 读取(§对抗复审标记的 must-check)。
11. gc 测试:加 `gcAliasClaims` 回收(含孤儿:有认领键无 self 记录)+ lease 守卫复用保护用例。
12. `redis-xmachine.test.mjs`:跨机别名认领相应调整。

## 9. 保持不变的关键不变量

- **跨进程/跨机别名互斥**:`createIfAbsent`(O_EXCL / SET NX)仍是第二层硬保证,与今天 tryCreate 同级。
- **自愈回收 ABA 安全**:`casDelete` lease 守卫 = 今天 steal 守卫,FS advisory / Redis 强原子等级原样。**gc 兜底回收用同一 lease 守卫,同等级**——FS 下 gc 与 self-heal 一样是 advisory(read→captureUnlink 窗口),不声称跨进程绝对防复用;该窗口的极罕见 FS 双授与今天 self-heal 既有窗口同源,非本设计新增。
- **resume 幂等**:`get` + `sid===sid` 短路不变。
- **别名复用保护**:lease 守卫(认领换代即换 lease)使 gc 与 self-heal 都不会删到新一代认领,FS advisory / Redis 强原子。
- **零依赖 FS 默认路径**:KV 新原语在 FS 后端零新依赖(复用 createJsonExclusive)。

## 10. 可选的进一步统一(YAGNI 边界外,仅记录)

长远若出现第三个「原子命名认领」消费者,可把 `createIfAbsent`/`casDelete` 的两后端实现抽成共享 `AtomicCellOps` helper,供 KVStore 与 LockStore 底层原语共用。当前**不做**——两消费者不足以触发抽象,且 LockStore 原语已稳定。
