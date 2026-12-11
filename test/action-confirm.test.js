// 动作确认回归测试：act 用单调的消息序号判断“发出去之后的新广播”，
// 不能依赖 seen 缓冲长度——缓冲到 64 条上限后长度不再增长。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DdzClient } from '../lib/client.js'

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

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 5))
}

async function connectedClient() {
  FakeWebSocket.instances = []
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      token: 'acct.test',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      account: { playerId: 'p1', nickname: 'tester' },
    }),
  })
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
  ws.emit({ type: 'welcome', payload: { playerId: 'p1', nickname: 'tester', authenticated: true } })
  await pending
  return { client, ws }
}

test('seen 缓冲满 64 条后 expect 仍能匹配新广播', async () => {
  const { client, ws } = await connectedClient()
  // waitOutcome 的计时器是 unref 的；测试进程需要一个自己的句柄，等待结果期间不被提前退出。
  const keepAlive = setTimeout(() => {}, 1_000)
  ws.emit({
    type: 'room_state',
    payload: {
      code: 'ABC123',
      roomId: 'r1',
      phase: 'playing',
      seats: [{ seat: 0, playerId: 'p1' }],
      handCounts: [17, 17, 17],
    },
  })
  // 服务端每次动作会广播多条消息，几手之后缓冲就会到达上限。
  for (let i = 0; i < 70; i += 1) ws.emit({ type: 'notice', payload: { code: 'n', message: String(i) } })
  assert.equal(client.seen.length, 64)

  const promise = client.act('pass', undefined, { timeoutMs: 400, expect: ['play_event'] })
  await tick()
  ws.emit({ type: 'play_event', payload: { seat: 0, action: 'pass', handCount: 17, multiplier: 1 } })
  const result = await promise
  clearTimeout(keepAlive)
  assert.equal(result.confirmed, true)
  assert.equal(client.state.passCount, 1)
  client.close()
})
