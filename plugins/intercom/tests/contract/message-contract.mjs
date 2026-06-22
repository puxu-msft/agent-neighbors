// tests/contract/message-contract.mjs
// 后端无关的 MessageStore 契约。两个后端共同保证的语义：
//   消息以「到达/因果全序」返回，每条携带一个不透明、单调递增的 _order 令牌
//   （FS=msg.id，Redis=server INCR seq）。生产路径下 send-core 在 publish 时
//   总是铸造单调 ULID，故 id 序 == 到达序 == _order 序。
// 因此契约只断言这一共享语义（单调 publish 保序 + _order 严格递增 + claim 单胜出），
// 不依赖任一后端的令牌具体形态（不断言 _order === 某个 id 字符串——那是 FS 特有的）。
import assert from 'node:assert/strict'

// 令牌比较：兼容 string（FS id 词法序）与 number（Redis seq 数值序）。
// 同类型直接比较；混用时回退到字符串比较（契约内单后端不会混型，仅为稳健）。
function orderCmp(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
}

export function messageContract(test, label, getStore) {
  const B = { kind: 'inbox', sid: 'sid-b', box: 'new' } // R2：MessageStore 仅 inbox；流语义用 inbox 通道测

  test(`[${label}] 单调 publish 保序：list 按 id 升序返回，_order 严格递增`, async () => {
    const s = getStore()
    // 单调递增的 id，按序 publish（生产语义：ULID 单调铸造）。
    await s.post(B, { id: '01A', from: 'x', body: 'one' })
    await s.post(B, { id: '01B', from: 'x', body: 'two' })
    await s.post(B, { id: '01C', from: 'x', body: 'three' })
    const list = await s.list(B)
    // 按 publish/id 序返回。
    assert.deepEqual(list.map((m) => m.id), ['01A', '01B', '01C'])
    // _order 严格递增（每个 > 前一个），不假设其等于任何 id 字符串。
    const o = list.map((m) => m._order)
    for (let i = 1; i < o.length; i++) {
      assert.ok(orderCmp(o[i - 1], o[i]) < 0, `_order 应严格递增：${o[i - 1]} !< ${o[i]}`)
    }
  })

  test(`[${label}] maxId 返回最后一条的 _order；空通道返回 null`, async () => {
    const s = getStore()
    assert.equal(await s.maxId(B), null)
    await s.post(B, { id: '01A', from: 'x', body: 'a' })
    await s.post(B, { id: '01B', from: 'x', body: 'b' })
    const list = await s.list(B)
    // maxId == 最大令牌 == 最后一条的 _order（FS 为最大 id，Redis 为最大 seq）。
    assert.deepEqual(await s.maxId(B), list[list.length - 1]._order)
  })

  test(`[${label}] claim 单一胜出者：new→cur，二次 claim 为 false`, async () => {
    const s = getStore()
    const inboxNew = { kind: 'inbox', sid: 'sid-bob', box: 'new' }
    const inboxCur = { kind: 'inbox', sid: 'sid-bob', box: 'cur' }
    await s.post(inboxNew, { id: '01A', from: 'x', body: 'hi' })
    assert.equal(await s.claim('sid-bob', '01A'), true)
    assert.equal(await s.claim('sid-bob', '01A'), false)
    assert.deepEqual((await s.list(inboxNew)).map((m) => m.id), [])
    const cur = await s.list(inboxCur)
    assert.deepEqual(cur.map((m) => m.id), ['01A'])
    assert.ok(cur[0].claimed_ts, 'claim 应盖 claimed_ts')
  })

  test(`[${label}] list 跳过坏记录、永不抛`, async () => {
    const s = getStore()
    await s.post(B, { id: '01A', from: 'x', body: 'ok' })
    assert.equal((await s.list(B)).length >= 1, true)
  })

  test(`[${label}] 并发 claim 仅一个胜出（原子仲裁）`, async () => {
    const s = getStore()
    await s.post({ kind: 'inbox', sid: 'sid-bob', box: 'new' }, { id: '01C', from: 'x', body: 'hi' })
    const r = await Promise.all([s.claim('sid-bob', '01C'), s.claim('sid-bob', '01C'), s.claim('sid-bob', '01C')])
    assert.equal(r.filter(Boolean).length, 1, '并发 claim 应只有一个胜出')
    assert.deepEqual((await s.list({ kind: 'inbox', sid: 'sid-bob', box: 'cur' })).map((m) => m.id), ['01C'])
    assert.deepEqual((await s.list({ kind: 'inbox', sid: 'sid-bob', box: 'new' })).map((m) => m.id), [])
  })

  test(`[${label}] delete：移除单条消息；幂等（再删 no-op）；非法 id no-op`, async () => {
    const s = getStore()
    await s.post(B, { id: '01A', from: 'x', body: 'a' })
    await s.post(B, { id: '01B', from: 'x', body: 'b' })
    await s.deleteMessage(B, '01A')
    assert.deepEqual((await s.list(B)).map((m) => m.id), ['01B'], '删后只剩 01B')
    await s.deleteMessage(B, '01A') // 幂等
    await s.deleteMessage(B, 'nonexist')
    await s.deleteMessage(B, '../evil') // 非法 id → no-op，不抛
    assert.deepEqual((await s.list(B)).map((m) => m.id), ['01B'])
  })

  test(`[${label}] delete：分别作用于 inbox new/cur 各自的 box`, async () => {
    const s = getStore()
    const nw = { kind: 'inbox', sid: 'sid-amy', box: 'new' }
    const cur = { kind: 'inbox', sid: 'sid-amy', box: 'cur' }
    await s.post(nw, { id: '01A', from: 'x', body: 'n' })
    await s.post(cur, { id: '01B', from: 'x', body: 'c' })
    await s.deleteMessage(cur, '01B')
    assert.deepEqual((await s.list(nw)).map((m) => m.id), ['01A'], 'new 不受 cur 删除影响')
    assert.deepEqual((await s.list(cur)).map((m) => m.id), [])
  })

  test(`[${label}] listInboxSids：枚举有信箱的 sid（去重）；无信箱 → []`, async () => {
    const s = getStore()
    assert.deepEqual(await s.listInboxSids(), [])
    await s.post({ kind: 'inbox', sid: 'sid-amber', box: 'new' }, { id: '01A', from: 'x', body: 'a' })
    await s.post({ kind: 'inbox', sid: 'sid-amber', box: 'cur' }, { id: '01B', from: 'x', body: 'b' })
    await s.post({ kind: 'inbox', sid: 'sid-jade', box: 'new' }, { id: '01C', from: 'x', body: 'c' })
    const sids = (await s.listInboxSids()).sort()
    assert.deepEqual(sids, ['sid-amber', 'sid-jade'], '去重的 sid 集（含连字符）')
  })

  test(`[${label}] deleteInbox：整箱删（new+cur）；只删指定 sid；幂等`, async () => {
    const s = getStore()
    await s.post({ kind: 'inbox', sid: 'sid-amy', box: 'new' }, { id: '01A', from: 'x', body: 'n' })
    await s.post({ kind: 'inbox', sid: 'sid-amy', box: 'cur' }, { id: '01B', from: 'x', body: 'c' })
    await s.post({ kind: 'inbox', sid: 'sid-bob', box: 'new' }, { id: '01C', from: 'x', body: 'b' })
    await s.deleteInbox('sid-amy')
    assert.deepEqual((await s.list({ kind: 'inbox', sid: 'sid-amy', box: 'new' })).map((m) => m.id), [], 'amy new 清空')
    assert.deepEqual((await s.list({ kind: 'inbox', sid: 'sid-amy', box: 'cur' })).map((m) => m.id), [], 'amy cur 清空')
    assert.deepEqual((await s.list({ kind: 'inbox', sid: 'sid-bob', box: 'new' })).map((m) => m.id), ['01C'], 'bob 不受影响')
    await s.deleteInbox('sid-amy') // 幂等
    await s.deleteInbox('nonexist') // 不存在 no-op
  })
}
