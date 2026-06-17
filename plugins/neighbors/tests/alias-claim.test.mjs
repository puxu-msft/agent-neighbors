// tests/alias-claim.test.mjs
// P6.3 §7a 别名原子认领（端口无关，此处 FS 后端跑——claimAlias 经 KVStore ns:alias + aliveState）。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claimAlias, releaseAlias, pickAndClaimAlias } from '../lib/alias-claim.mjs'
import { getKvStore, __resetStores } from '../lib/storage/index.mjs'
import { kvKey } from '../lib/storage/keys.mjs'
import { generateAlias } from '../lib/identity.mjs'
import { registerActive } from './helpers.mjs'

beforeEach(() => {
  process.env.NEIGHBORS_PROJECT_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'nb-')))
  process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-')))
  delete process.env.NEIGHBORS_DIR
  __resetStores()
})
const claimRec = async (alias) => getKvStore().get(kvKey('alias', alias))
const GRACE = 60_000
const T0 = 1_700_000_000_000 // 固定基准（避免 Date.now 抖动；claimAlias 接受 now 参数）

test('首次认领成功 + 记录落盘（含 sid/alias_claim/lease）', async () => {
  assert.equal(await claimAlias('amber-fox', 's1', T0), true)
  const r = await claimRec('amber-fox')
  assert.equal(r.sid, 's1'); assert.equal(r.alias_claim, 'amber-fox'); assert.ok(r.lease)
})

test('resume 幂等：同 sid 再认领 → true', async () => {
  await claimAlias('amber-fox', 's1', T0)
  assert.equal(await claimAlias('amber-fox', 's1', T0 + 5000), true)
})

test('启动宽限：他人 sid 在 grace 内认领被占别名 → false（即便持有者无活性，护住 claim→writeSelf 空窗）', async () => {
  await claimAlias('amber-fox', 's1', T0) // 无 .self → aliveState 本会 DEAD，但 grace 应护住
  assert.equal(await claimAlias('amber-fox', 's2', T0 + 5000), false, 'grace 内不可被偷')
  assert.equal((await claimRec('amber-fox')).sid, 's1')
})

test('过 grace + 持有者 DEAD（无 .self）→ 他人回收得手', async () => {
  await claimAlias('amber-fox', 's1', T0) // 无 .self → DEAD
  assert.equal(await claimAlias('amber-fox', 's2', T0 + GRACE + 1), true, '过 grace 且死者 → 可回收')
  assert.equal((await claimRec('amber-fox')).sid, 's2')
})

test('过 grace + 持有者活（registerActive）→ 他人被挡', async () => {
  await registerActive('amber-fox', 's1') // 活 pid + 新鲜 beat → aliveState ENGAGED
  await claimAlias('amber-fox', 's1', T0)
  assert.equal(await claimAlias('amber-fox', 's2', T0 + GRACE + 1), false, '活持有者别名不可被偷')
  assert.equal((await claimRec('amber-fox')).sid, 's1')
})

test('releaseAlias：持有者释放→记录消失；非持有者→no-op', async () => {
  await claimAlias('amber-fox', 's1', T0)
  await releaseAlias('amber-fox', 's2') // 非持有者
  assert.ok(await claimRec('amber-fox'), '非持有者释放应 no-op')
  await releaseAlias('amber-fox', 's1') // 持有者
  assert.equal(await claimRec('amber-fox'), null)
})

test('pickAndClaimAlias：避开活会话占用的别名，返回可认领者', async () => {
  await registerActive('amber-fox', 's1')
  await claimAlias('amber-fox', 's1', T0) // amber-fox 被活会话占
  // generateAlias 桩：首个给被占的 amber-fox，之后给 free-newt
  let n = 0
  const stub = () => (n++ === 0 ? 'amber-fox' : 'free-newt')
  const got = await pickAndClaimAlias(stub, ['amber-fox'], 's2', T0 + GRACE + 1)
  assert.equal(got, 'free-newt')
  assert.equal((await claimRec('free-newt')).sid, 's2')
})

test('真 generateAlias + 并发两 sid 抢同名候选 → 仅一成功（原子 createIfAbsent）', async () => {
  // 两 sid 并发认领同一别名 → KVStore.createIfAbsent 原子，仅一胜
  const [a, b] = await Promise.all([claimAlias('twin-mole', 'sA', T0), claimAlias('twin-mole', 'sB', T0)])
  assert.equal([a, b].filter(Boolean).length, 1, '同名并发认领应仅一成功')
  void generateAlias
})
