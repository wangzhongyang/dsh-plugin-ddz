import test from 'node:test'
import assert from 'node:assert/strict'
import { DdzClient, DdzError } from '../lib/client.js'

class FakeWebSocket {
  static instances = []
  constructor(url) {
    this.url = url
    this.readyState = 1
    this.sent = []
    FakeWebSocket.instances.push(this)
    setTimeout(() => this.onopen?.(), 0)
  }
  send(raw) {
    this.sent.push(JSON.parse(raw))
  }
  close() {
    this.readyState = 3
    this.onclose?.()
  }
  emit(message) {
    this.onmessage?.({ data: JSON.stringify({ v: 2, ...message }) })
  }
}

function stubLogin() {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      token: 'acct.test',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      account: { playerId: 'p1', nickname: 'tester' },
    }),
  })
}

async function connectedClient() {
  FakeWebSocket.instances = []
  stubLogin()
  const client = new DdzClient({
    serverUrl: 'ws://test',
    apiBase: 'http://test',
    email: 'a@example.com',
    getPassword: async () => 'pw',
    WebSocketImpl: FakeWebSocket,
    logger: () => {},
  })
  const pending = client.ensure()
  for (let i = 0; i < 20 && FakeWebSocket.instances.length === 0; i += 1) await tick()
  const ws = FakeWebSocket.instances[0]
  await tick()
  assert.equal(ws.sent[0].type, 'hello')
  assert.equal(ws.sent[0].payload.token, 'acct.test')
  ws.emit({ type: 'welcome', payload: { playerId: 'p1', nickname: 'tester', authenticated: true } })
  await pending
  return { client, ws }
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 5))
}

test('登录后 hello 带账号 token 并收到 welcome', async () => {
  const { client } = await connectedClient()
  assert.equal(client.welcomed, true)
  assert.equal(client.state.playerId, 'p1')
  assert.equal(client.snapshot().account.email, 'a@example.com')
  client.close()
})

test('动作错误按 seq 关联并抛出', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('play', { cards: [1, 2] })
  await tick()
  const sent = ws.sent.at(-1)
  assert.equal(sent.type, 'play')
  ws.emit({ type: 'error', seq: sent.seq, payload: { code: 'ILLEGAL_CARDS', message: '牌型非法' } })
  await assert.rejects(promise, (error) => error instanceof DdzError && error.code === 'ILLEGAL_CARDS')
  client.close()
})

test('sync_state 更新手牌与动作，waitTurn 立即返回', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({ type: 'room_state', payload: { code: 'ABC123', roomId: 'r1', phase: 'playing', seats: [{ seat: 0, playerId: 'p1' }], handCounts: [3, 3, 3] } })
  ws.emit({ type: 'sync_state', payload: { seat: 0, hand: [0, 4], phase: 'playing', turnSeat: 0, actions: ['play', 'pass'], handCounts: [3, 3, 3] } })
  const state = await client.waitTurn(1000)
  assert.equal(state.yourTurn, true)
  assert.equal(state.reason, 'your_turn')
  assert.deepEqual(state.hand, [
    { id: 0, text: '♠3' },
    { id: 4, text: '♠4' },
  ])
  client.close()
})

test('观战状态与公开快照', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('spectate_room', { code: 'ABC123' }, { timeoutMs: 300 })
  await tick()
  ws.emit({ type: 'spectate_state', payload: { active: true, code: 'ABC123', roomId: 'r1' } })
  ws.emit({
    type: 'sync_state',
    payload: {
      seat: -1,
      hand: [],
      actions: [],
      phase: 'playing',
      turnSeat: 1,
      multiplier: 2,
      landlordSeat: 0,
      bottomCards: [52, 53, 0],
      handCounts: [17, 17, 20],
      playedCards: [1, 2],
      lastPlay: { cards: [1, 2] },
    },
  })
  await promise
  assert.equal(client.state.spectating, true)
  assert.equal(client.state.roomCode, 'ABC123')
  assert.equal(client.state.hand.length, 0)
  assert.deepEqual(client.state.actions, [])
  client.close()
})

test('AUTH_EXPIRED 清空 token 并抛出', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({ type: 'error', seq: 99, payload: { code: 'AUTH_EXPIRED', message: '登录已过期' } })
  assert.equal(client.token, '')
  assert.equal(client.authError.code, 'AUTH_EXPIRED')
  client.close()
})

test('配置支持 getter 与 volatile 活引用', async () => {
  FakeWebSocket.instances = []
  let seenUrl = ''
  globalThis.fetch = async (url) => {
    seenUrl = String(url)
    return {
      ok: true,
      status: 200,
      json: async () => ({ token: 'acct.live', expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
    }
  }
  const client = new DdzClient({
    serverUrl: () => 'ws://live',
    apiBase: { get: () => 'http://live' },
    email: { get: () => 'live@example.com' },
    getPassword: async () => 'pw',
    WebSocketImpl: FakeWebSocket,
    logger: () => {},
  })
  const pending = client.ensure()
  for (let i = 0; i < 20 && FakeWebSocket.instances.length === 0; i += 1) await tick()
  FakeWebSocket.instances[0].emit({ type: 'welcome', payload: { playerId: 'p9', nickname: 'live' } })
  await pending
  assert.equal(seenUrl, 'http://live/api/auth/login')
  assert.equal(client.snapshot().account.email, 'live@example.com')
  assert.equal(FakeWebSocket.instances[0].url, 'ws://live')
  client.close()
})

test('verifyLogin 未连接时强制重新登录并返回账号', async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({
        token: `acct.${calls}`,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        account: { playerId: 'p1', nickname: 'tester' },
      }),
    }
  }
  const client = new DdzClient({
    serverUrl: 'ws://test',
    apiBase: 'http://test',
    email: 'a@example.com',
    getPassword: async () => 'pw',
    WebSocketImpl: FakeWebSocket,
    logger: () => {},
  })
  const first = await client.verifyLogin()
  assert.equal(first.ok, true)
  assert.equal(first.email, 'a@example.com')
  assert.equal(first.playerId, 'p1')
  assert.equal(first.nickname, 'tester')
  assert.equal(first.authenticated, true)
  assert.equal(first.connected, false)
  assert.equal(calls, 1)
  // 缓存了 token 也要再验一次：号码没变就不该再请求；改了密码才需要真验证。
  await client.verifyLogin()
  assert.equal(calls, 2)
  client.close()
})

test('verifyLogin 把服务端拒绝原样抛出', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ code: 'invalid_credentials', message: '邮箱或密码错误' }),
  })
  const client = new DdzClient({
    serverUrl: 'ws://test',
    apiBase: 'http://test',
    email: 'nobody@example.com',
    getPassword: async () => 'wrong',
    WebSocketImpl: FakeWebSocket,
    logger: () => {},
  })
  await assert.rejects(client.verifyLogin(), (error) => {
    assert.ok(error instanceof DdzError)
    assert.equal(error.code, 'invalid_credentials')
    assert.equal(error.message, '邮箱或密码错误')
    return true
  })
  client.close()
})

test('verifyLogin 没有邮箱时直接报 NO_EMAIL', async () => {
  const client = new DdzClient({
    serverUrl: 'ws://test',
    apiBase: 'http://test',
    email: '',
    getPassword: async () => 'pw',
    WebSocketImpl: FakeWebSocket,
    logger: () => {},
  })
  await assert.rejects(client.verifyLogin(), (error) => error instanceof DdzError && error.code === 'NO_EMAIL')
  client.close()
})

test('服务端把 seq 放在 payload 里也能关联错误', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('play', { cards: [1] }, { timeoutMs: 1_000 })
  await tick()
  const sent = ws.sent.at(-1)
  // 真实服务端信封 seq 恒为 0，请求 seq 只回写在 payload.seq 上。
  ws.emit({ type: 'error', payload: { code: 'ILLEGAL_CARDS', message: '牌型非法', seq: sent.seq } })
  await assert.rejects(promise, (error) => error instanceof DdzError && error.code === 'ILLEGAL_CARDS' && error.message === '牌型非法')
  client.close()
})

test('加倍窗口关闭后 double 直接报错，不再静默 confirmed:false', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({ type: 'room_state', payload: { code: 'ABC123', roomId: 'r1', phase: 'doubling', seats: [{ seat: 0, playerId: 'p1' }], handCounts: [17, 17, 17] } })
  ws.emit({ type: 'double_state', payload: { pendingSeats: [0], deadline: Date.now() + 10_000, levels: [0, 0, 0] } })
  assert.deepEqual(client.snapshot().pendingDoubleSeats, [0])
  assert.deepEqual(client.snapshot().doubleLevels, [0, 0, 0])

  // 进入出牌阶段后 pendingDoubleSeats 清空，此时再加倍要给出可读错误。
  ws.emit({ type: 'play_state', payload: { turnSeat: 2, handCounts: [10, 10, 10], actions: [] } })
  assert.deepEqual(client.snapshot().pendingDoubleSeats, [])
  await assert.rejects(client.double(1), (error) => error instanceof DdzError && error.code === 'DOUBLE_NOT_PENDING')
  client.close()
})

test('别的座位的 double_event 不算我的回执', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({ type: 'room_state', payload: { code: 'ABC123', roomId: 'r1', phase: 'doubling', seats: [{ seat: 0, playerId: 'p1' }], handCounts: [17, 17, 17] } })
  const promise = client.act('double', { level: 1 }, { timeoutMs: 300, expect: ['double_event'] })
  await tick()
  ws.emit({ type: 'double_event', payload: { seat: 1, level: 2, pendingSeats: [] } })
  const missed = await promise
  assert.equal(missed.confirmed, false)

  const mine = client.act('double', { level: 1 }, { timeoutMs: 1_000, expect: ['double_event'] })
  await tick()
  ws.emit({ type: 'double_event', payload: { seat: 0, level: 1, pendingSeats: [] } })
  const hit = await mine
  assert.equal(hit.confirmed, true)
  client.close()
})

test('不带座位的事件按类型匹配', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('leave_room', undefined, { timeoutMs: 1_000, expect: ['room_closed'] })
  await tick()
  ws.emit({ type: 'room_closed', payload: { reason: 'left' } })
  const result = await promise
  assert.equal(result.confirmed, true)
  client.close()
})

test('叫地主阶段按 turnSeat 推导决策（实时消息不带 actions）', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({ type: 'room_state', payload: { code: 'ABC123', roomId: 'r1', phase: 'bidding', seats: [{ seat: 0, playerId: 'p1' }], handCounts: [17, 17, 17] } })
  ws.emit({ type: 'bid_state', payload: { phase: 'bidding', turnSeat: 0, deadline: Date.now() + 15_000, candidateSeat: -1, callCount: 0 } })
  assert.deepEqual(client.snapshot().actions, ['call', 'pass'])
  assert.equal(client.snapshot().yourTurn, true)

  ws.emit({ type: 'bid_state', payload: { phase: 'bidding', turnSeat: 1, deadline: Date.now() + 15_000, candidateSeat: -1, callCount: 0 } })
  assert.deepEqual(client.snapshot().actions, [])
  assert.equal(client.snapshot().yourTurn, false)
  client.close()
})

test('加倍窗口按 pendingDoubleSeats 推导决策', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({ type: 'room_state', payload: { code: 'ABC123', roomId: 'r1', phase: 'doubling', seats: [{ seat: 0, playerId: 'p1' }], handCounts: [17, 17, 17] } })
  ws.emit({ type: 'double_state', payload: { pendingSeats: [0, 1, 2], deadline: Date.now() + 10_000, levels: [0, 0, 0] } })
  assert.deepEqual(client.snapshot().actions, ['double'])
  assert.equal(client.snapshot().yourTurn, true)

  ws.emit({ type: 'double_state', payload: { pendingSeats: [1, 2], deadline: Date.now() + 10_000 } })
  assert.deepEqual(client.snapshot().actions, [])
  client.close()
})

test('服务端下发的 actions 优先于推导', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({ type: 'room_state', payload: { code: 'ABC123', roomId: 'r1', phase: 'bidding', seats: [{ seat: 0, playerId: 'p1' }], handCounts: [17, 17, 17] } })
  // 快照（sync_state）会带 actions，应以服务端为准
  ws.emit({ type: 'sync_state', payload: { seat: 0, phase: 'bidding', turnSeat: 0, hand: [0], actions: ['call'], handCounts: [1, 1, 1] } })
  assert.deepEqual(client.snapshot().actions, ['call'])
  client.close()
})

test('ack 带错误码时抛错', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('play', { cards: [1] }, { timeoutMs: 1_000, expect: ['play_event'] })
  await tick()
  const sent = ws.sent.at(-1)
  ws.emit({ type: 'ack', payload: { seq: sent.seq, code: 'ILLEGAL_CARDS', message: '牌型非法' } })
  await assert.rejects(promise, (error) => error instanceof DdzError && error.code === 'ILLEGAL_CARDS')
  client.close()
})

test('ack 不等于完成：有 expect 时仍以广播为准', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('quick_match', undefined, { timeoutMs: 400, expect: ['room_state'] })
  await tick()
  const sent = ws.sent.at(-1)
  // 服务端先回 ack（入队成功），组桌后的 room_state 还没来
  ws.emit({ type: 'ack', payload: { seq: sent.seq } })
  ws.emit({ type: 'queue_state', payload: { size: 1, joined: true } })
  const result = await promise
  assert.equal(result.confirmed, false)
  client.close()
})

test('没有 expect 时 ack 即可确认', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('ping', undefined, { timeoutMs: 1_000 })
  await tick()
  const sent = ws.sent.at(-1)
  ws.emit({ type: 'ack', payload: { seq: sent.seq } })
  const result = await promise
  assert.equal(result.confirmed, true)
  client.close()
})

test('add_ai 发送协议并在新 room_state 到达后确认', async () => {
  const { client, ws } = await connectedClient()
  ws.emit({
    type: 'room_state',
    payload: { code: 'ABC123', roomId: 'r1', phase: 'waiting', seats: [{ seat: 0, playerId: 'p1', ready: false }], handCounts: [0, 0, 0] },
  })
  const promise = client.act('add_ai', undefined, { timeoutMs: 1_000, expect: ['room_state'] })
  await tick()
  const sent = ws.sent.at(-1)
  assert.equal(sent.type, 'add_ai')
  ws.emit({
    type: 'room_state',
    payload: {
      code: 'ABC123',
      roomId: 'r1',
      phase: 'waiting',
      seats: [
        { seat: 0, playerId: 'p1', ready: false },
        { seat: 1, playerId: 'ai-1', nickname: 'AI', isAgent: true, ready: true },
      ],
      handCounts: [0, 0, 0],
    },
  })
  const result = await promise
  assert.equal(result.confirmed, true)
  client.close()
})

test('add_ai 被服务端拒绝时抛出错误码', async () => {
  const { client, ws } = await connectedClient()
  const promise = client.act('add_ai', undefined, { timeoutMs: 1_000, expect: ['room_state'] })
  await tick()
  const sent = ws.sent.at(-1)
  ws.emit({ type: 'error', seq: sent.seq, payload: { code: 'ROOM_FULL', message: '房间已满' } })
  await assert.rejects(promise, (error) => error instanceof DdzError && error.code === 'ROOM_FULL')
  client.close()
})
