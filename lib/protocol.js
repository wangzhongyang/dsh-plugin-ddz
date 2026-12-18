// 与 docs/protocol.md（协议 v2）对应的常量与纯函数。

export const PROTOCOL_VERSION = 2

export const MSG = {
  hello: 'hello',
  welcome: 'welcome',
  error: 'error',
  quickMatch: 'quick_match',
  cancelMatch: 'cancel_match',
  createRoom: 'create_room',
  joinRoom: 'join_room',
  spectateRoom: 'spectate_room',
  leaveSpectate: 'leave_spectate',
  leaveRoom: 'leave_room',
  addAi: 'add_ai',
  ready: 'ready',
  reveal: 'reveal',
  bid: 'bid',
  double: 'double',
  play: 'play',
  pass: 'pass',
  hint: 'hint',
  setAuto: 'set_auto',
  listRooms: 'list_rooms',
  profile: 'profile',
  rematch: 'rematch',
  ping: 'ping',
  pong: 'pong',
  queueState: 'queue_state',
  roomState: 'room_state',
  deal: 'deal',
  revealEvent: 'reveal_event',
  bidState: 'bid_state',
  bidEvent: 'bid_event',
  landlord: 'landlord',
  handUpdate: 'hand_update',
  doubleState: 'double_state',
  doubleEvent: 'double_event',
  playState: 'play_state',
  playEvent: 'play_event',
  gameOver: 'game_over',
  playerStatus: 'player_status',
  autoState: 'auto_state',
  roomClosed: 'room_closed',
  spectateState: 'spectate_state',
  roomList: 'room_list',
  profileState: 'profile_state',
  notice: 'notice',
  // 服务端 2026-12 新增：动作已接受并应用，带请求 seq 与 ack 消息。
  ack: 'ack',
  syncState: 'sync_state',
  hintResult: 'hint_result',
}

export const SUIT_SYMBOLS = ['♠', '♥', '♣', '♦']
const RANK_LABELS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2']

/** 牌 ID（0..53）转成人类可读文本；52 小王，53 大王。 */
export function cardText(id) {
  if (!Number.isInteger(id) || id < 0 || id > 53) return `?${id}`
  if (id === 52) return '小王'
  if (id === 53) return '大王'
  return `${SUIT_SYMBOLS[id % 4]}${RANK_LABELS[Math.floor(id / 4)]}`
}

/** 手牌转为 [{id,text}]，方便模型直接引用 id。 */
export function cards(list) {
  if (!Array.isArray(list)) return []
  return list.map((id) => ({ id, text: cardText(id) }))
}

/**
 * 决策点指纹：阶段 + 轮次座位 + 上一手 + 不出次数 + 自己是否待加倍 + 手牌长度。
 * 只有指纹变化且当前有可执行动作时才认为轮到模型。
 */
export function decisionKey(state) {
  const last = state.lastPlay && Array.isArray(state.lastPlay.cards) ? state.lastPlay.cards.join(',') : ''
  const pendingDouble = Array.isArray(state.pendingDoubleSeats) && state.pendingDoubleSeats.includes(state.seat)
  return [
    state.phase,
    state.turnSeat,
    last,
    state.passCount,
    pendingDouble ? 1 : 0,
    Array.isArray(state.hand) ? state.hand.length : 0,
  ].join('|')
}

/**
 * 当前需要我做的决策。
 *
 * 出牌阶段直接信服务端按座位下发的 actions（play_state 只发给当前回合玩家）。
 * 叫地主与加倍是实时窗口：bid_state / double_state 不携带 actions，快照（sync_state）
 * 才带——这是服务端 2026-12-12 确认的协议范围，所以这两个阶段由客户端按
 * turnSeat / pendingDoubleSeats 推导。推导结果只在服务端没给 actions 时补位。
 */
export function decisionsOf(state) {
  if (state.phase === 'doubling') {
    const pending = Array.isArray(state.pendingDoubleSeats) ? state.pendingDoubleSeats : []
    if (pending.includes(state.seat)) return ['double']
  }
  const declared = Array.isArray(state.actions) ? state.actions : []
  if (declared.length > 0) return declared
  if (state.phase === 'bidding' && state.turnSeat >= 0 && state.turnSeat === state.seat) {
    return ['call', 'pass']
  }
  return []
}

/** 当前是否有可执行动作。 */
export function needsAction(state) {
  return decisionsOf(state).length > 0
}

/** 观战快照只保留公开字段。 */
export function publicSpectatorSnapshot(state) {
  return {
    active: state.spectating,
    roomCode: state.roomCode,
    phase: state.phase,
    turnSeat: state.turnSeat,
    deadline: state.deadline,
    multiplier: state.multiplier,
    landlordSeat: state.landlordSeat,
    bottomCards: cards(state.bottomCards),
    handCounts: state.handCounts,
    revealedSeats: state.revealedSeats,
    lastPlay: state.lastPlay,
    playedCards: cards(state.playedCards),
    passCount: state.passCount,
    settlement: state.settlement,
  }
}
