// 对本地/测试服的端到端检查：登录 → 快速匹配 → 叫地主 → 观战。
// 用法：DDZ_BASE=http://127.0.0.1:8914 node scripts/integration.mjs
import { DdzClient } from '../lib/client.js'

const base = process.env.DDZ_BASE || 'http://127.0.0.1:8914'
const wsUrl = base.replace(/^http/, 'ws') + '/ws'
const password = 'plugin-test-123'

async function register(tag) {
  const email = `plugin-${tag}-${Date.now()}@example.com`
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, nickname: `插件${tag}`, password }),
  })
  if (!res.ok) throw new Error(`注册失败 ${res.status}: ${await res.text()}`)
  return email
}

function makeClient(email) {
  return new DdzClient({
    serverUrl: wsUrl,
    apiBase: base,
    email,
    getPassword: async () => password,
    autoReconnect: false,
    logger: (message) => console.log(`[client] ${message}`),
    onType: process.env.DDZ_DEBUG ? (type) => console.log(`[msg] ${type}`) : null,
  })
}

const emailA = await register('a')
const player = makeClient(emailA)
await player.ensure()
console.log('quick_match:', JSON.stringify(await player.act('quick_match', undefined, { timeoutMs: 9_000, expect: ['room_state'] })))

const state = await player.getState(9_000)
console.log('room:', state.roomCode, 'phase:', state.phase, 'seat:', state.seat, 'players:', state.handCounts)

const turn1 = await player.waitTurn(20_000)
console.log('turn1:', JSON.stringify({ yourTurn: turn1.yourTurn, actions: turn1.actions, phase: turn1.phase }))
if (turn1.actions.includes('reveal')) await player.act('reveal')

const turn2 = await player.waitTurn(20_000)
console.log('turn2:', JSON.stringify({ yourTurn: turn2.yourTurn, actions: turn2.actions, phase: turn2.phase }))
if (turn2.actions.includes('bid_call')) await player.act('bid', { call: true })

if (turn2.actions.includes('pass')) {
  const act = await player.act('pass', undefined, { timeoutMs: 2_500, expect: ['play_state', 'play_event', 'hand_update'] })
  console.log('pass confirmed:', act.confirmed)
} else if (turn2.actions.includes('play') && turn2.hand.length > 0) {
  const act = await player.act('play', { cards: [turn2.hand[0].id] }, { timeoutMs: 2_500, expect: ['play_state', 'play_event', 'hand_update'] })
  console.log('play confirmed:', act.confirmed)
}

const turn3 = await player.waitTurn(20_000)
console.log('turn3:', JSON.stringify({ yourTurn: turn3.yourTurn, actions: turn3.actions, phase: turn3.phase }))

// 观战：另开一个账号建房间，第三个账号以观战者身份进入。
const emailB = await register('b')
const emailC = await register('c')
const host = makeClient(emailB)
const watcher = makeClient(emailC)
await host.ensure()
const created = await host.act('create_room', undefined, { timeoutMs: 4_000, expect: ['room_state'] })
const code = created.state.roomCode
console.log('created room:', code)

await watcher.ensure()
const spectate = await watcher.act('spectate_room', { code }, { timeoutMs: 3_000, expect: ['spectate_state'] })
console.log('spectate:', JSON.stringify({ confirmed: spectate.confirmed, spectating: spectate.state.spectating, roomCode: spectate.state.roomCode }))

const rooms = await watcher.listRooms()
console.log('room list contains:', rooms.some((room) => room.code === code))
console.log('spectate state:', JSON.stringify({ spectating: watcher.state.spectating, roomCode: watcher.state.roomCode, phase: watcher.state.phase, handCounts: watcher.state.handCounts }))

player.close()
host.close()
watcher.close()
