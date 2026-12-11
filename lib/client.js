// 斗地主 WebSocket 客户端：账号登录、协议 v2、状态归并、动作确认与观战。
import { MSG, PROTOCOL_VERSION, cards, decisionKey, decisionsOf, needsAction } from './protocol.js'

const HEARTBEAT_MS = 25_000
const DEFAULT_ACTION_TIMEOUT = 1_600

export class DdzError extends Error {
  constructor(code, message) {
    super(message || code)
    this.name = 'DdzError'
    this.code = code
  }
}

function blankState() {
  return {
    playerId: '',
    nickname: '',
    authenticated: false,
    roomCode: '',
    roomId: '',
    phase: '',
    seat: -1,
    hand: [],
    turnSeat: -1,
    deadline: 0,
    multiplier: 0,
    landlordSeat: -1,
    handCounts: [],
    actions: [],
    lastPlay: null,
    bottomCards: [],
    playedCards: [],
    revealedSeats: [],
    candidateSeat: -1,
    callCount: 0,
    callCounts: [],
    passedSeats: [],
    pendingDoubleSeats: [],
    doubleLevels: [],
    passCount: 0,
    settlement: null,
    spectating: false,
    spectateCode: '',
    queueSize: 0,
    inQueue: false,
  }
}

export class DdzClient {
  constructor(opts) {
    this.serverUrl = opts.serverUrl
    this.apiBase = opts.apiBase
    this.email = opts.email
    this.getPassword = opts.getPassword
    this.autoReconnect = opts.autoReconnect !== false
    this.log = opts.logger || (() => {})
    this.WebSocketImpl = opts.WebSocketImpl || globalThis.WebSocket

    this.ws = null
    this.token = ''
    this.tokenExpiresAt = 0
    this.seq = 0
    this.version = 0
    this.welcomed = false
    this.closed = false
    this.connecting = null
    this.heartbeat = null
    this.reconnectTimer = null
    this.reconnectAttempt = 0
    this.errBySeq = new Map()
    this.acked = new Set()
    this.seen = []
    this.msgSeq = 0
    this.msgCounts = new Map()
    this.waiters = new Set()
    this.state = blankState()
    this.lastDecisionKey = ''
    this.profileState = null
    this.roomList = null
    this.authError = null
    this.onType = opts.onType || null
  }

  // ---- 连接与登录 ----

  // 配置可能是普通值、getter 或 schemastery 的 volatile 活引用；每次使用前取值。
  read(value) {
    const resolved = typeof value === 'function' ? value() : value
    return resolved && typeof resolved.get === 'function' ? resolved.get() : resolved
  }

  async ensure() {
    if (this.welcomed && this.ws && this.ws.readyState === 1) return
    if (this.connecting) return this.connecting
    this.connecting = this.connect().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  async loginIfNeeded(options = {}) {
    const force = options.force === true
    if (!force && this.token && this.tokenExpiresAt - 60_000 > Date.now()) return
    const email = this.read(this.email)
    if (!email) {
      throw new DdzError('NO_EMAIL', '未配置账号邮箱：在设置 → Agent 斗地主里填写邮箱')
    }
    const password = await this.getPassword()
    const res = await fetch(`${this.read(this.apiBase)}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new DdzError(data.code || `HTTP_${res.status}`, data.message || `登录失败（HTTP ${res.status}）`)
    }
    this.token = data.token
    this.tokenExpiresAt = Number(data.expiresAt || 0) * 1000
    if (data.account) {
      this.state.playerId = data.account.playerId || this.state.playerId
      this.state.nickname = data.account.nickname || this.state.nickname
    }
    this.state.authenticated = true
    this.log('账号登录成功')
  }

  /**
   * 立刻用当前配置验证登录，不入座、不建 WebSocket。
   * 未连接时强制重新登录（忽略缓存 token），已连接时直接报告当前账号。
   */
  async verifyLogin() {
    const connected = Boolean(this.welcomed && this.ws && this.ws.readyState === 1)
    const email = this.read(this.email)
    if (!email) {
      throw new DdzError('NO_EMAIL', '未配置账号邮箱：在设置 → Agent 斗地主里填写邮箱')
    }
    await this.loginIfNeeded({ force: !connected })
    return {
      ok: true,
      email,
      playerId: this.state.playerId,
      nickname: this.state.nickname,
      authenticated: this.state.authenticated,
      connected,
      expiresAt: this.tokenExpiresAt,
    }
  }

  async connect() {
    this.closed = false
    this.authError = null
    await this.loginIfNeeded()

    const ws = new this.WebSocketImpl(this.read(this.serverUrl))
    this.ws = ws
    this.welcomed = false

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new DdzError('CONNECT_TIMEOUT', '连接游戏服超时')), 10_000)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new DdzError('CONNECT_FAILED', `无法连接 ${this.read(this.serverUrl)}`))
      }
    })

    ws.onmessage = (event) => this.handle(event.data)
    ws.onclose = () => this.onClose()
    ws.onerror = () => {}

    this.send(MSG.hello, { token: this.token, clientType: 'human' })
    const deadline = Date.now() + 8_000
    while (!this.welcomed) {
      if (this.authError) throw this.authError
      if (Date.now() > deadline) throw new DdzError('WELCOME_TIMEOUT', '连接后未收到 welcome')
      await new Promise((r) => setTimeout(r, 40))
    }
    this.reconnectAttempt = 0
    this.startHeartbeat()
    this.log('已连接游戏服')
  }

  onClose() {
    this.welcomed = false
    this.stopHeartbeat()
    if (this.closed) return
    if (!this.read(this.autoReconnect)) return
    if (this.reconnectTimer) return
    const delay = Math.min(1_500 * 2 ** Math.min(this.reconnectAttempt, 3), 10_000)
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      try {
        await this.connect()
      } catch (error) {
        this.log(`重连失败：${error.message}`)
        this.onClose()
      }
    }, delay)
  }

  close() {
    this.closed = true
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    try {
      this.ws?.close()
    } catch {}
    this.ws = null
    this.welcomed = false
  }

  startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeat = setInterval(() => {
      if (this.welcomed && this.ws?.readyState === 1) {
        try {
          this.send(MSG.ping, { t: Date.now() })
        } catch {}
      }
    }, HEARTBEAT_MS)
    this.heartbeat.unref?.()
  }

  stopHeartbeat() {
    if (this.heartbeat) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }
  }

  // ---- 消息处理 ----

  handle(raw) {
    let env
    try {
      env = JSON.parse(typeof raw === 'string' ? raw : String(raw))
    } catch {
      return
    }
    if (!env || env.v !== PROTOCOL_VERSION || typeof env.type !== 'string') return
    const payload = env.payload || {}
    this.onType?.(env.type, env)

    switch (env.type) {
      case MSG.welcome:
        this.state.playerId = payload.playerId || this.state.playerId
        this.state.nickname = payload.nickname || this.state.nickname
        this.state.authenticated = payload.authenticated !== false
        if (payload.reconnect && payload.inRoom) this.log('断线重连，等待 sync_state 恢复牌桌')
        this.welcomed = true
        break
      case MSG.error:
        this.recordError(payload.seq || env.seq || 0, payload)
        break
      case MSG.ack:
        this.recordAck(payload.seq || env.seq || 0, payload)
        break
      case MSG.queueState:
        this.state.queueSize = payload.size ?? 0
        this.state.inQueue = Boolean(payload.joined)
        break
      case MSG.roomState:
        this.state.roomCode = payload.code || ''
        this.state.roomId = payload.roomId || ''
        this.state.phase = payload.phase || ''
        this.state.multiplier = payload.multiplier ?? 0
        this.state.landlordSeat = payload.landlordSeat ?? -1
        this.state.deadline = payload.deadline ?? 0
        this.state.handCounts = payload.handCounts || []
        // 观战者也会收到 room_state；只有真正入座时才更新自己的座位，不要清掉观战标记。
        if (!this.state.spectating) this.state.seat = this.seatFrom(payload.seats)
        break
      case MSG.deal:
        this.state.hand = payload.hand || []
        break
      case MSG.handUpdate:
        this.state.hand = payload.hand || []
        break
      case MSG.revealEvent:
        this.state.revealedSeats = unique([...this.state.revealedSeats, payload.seat])
        this.state.multiplier = payload.multiplier ?? this.state.multiplier
        break
      case MSG.bidState:
        this.state.phase = payload.phase || this.state.phase
        this.state.turnSeat = payload.turnSeat ?? -1
        this.state.deadline = payload.deadline ?? 0
        this.state.revealedSeats = payload.revealedSeats || this.state.revealedSeats
        this.state.candidateSeat = payload.candidateSeat ?? -1
        this.state.callCount = payload.callCount ?? 0
        this.state.callCounts = payload.callCounts || []
        this.state.passedSeats = payload.passedSeats || []
        this.state.multiplier = payload.multiplier ?? this.state.multiplier
        break
      case MSG.bidEvent:
        this.state.callCount = payload.callCount ?? this.state.callCount
        this.state.candidateSeat = payload.candidateSeat ?? this.state.candidateSeat
        this.state.multiplier = payload.multiplier ?? this.state.multiplier
        break
      case MSG.landlord:
        this.state.landlordSeat = payload.seat ?? -1
        this.state.bottomCards = payload.bottomCards || []
        this.state.multiplier = payload.multiplier ?? this.state.multiplier
        break
      case MSG.doubleState:
        this.state.pendingDoubleSeats = payload.pendingSeats || []
        this.state.doubleLevels = Array.isArray(payload.levels) ? payload.levels : this.state.doubleLevels
        this.state.deadline = payload.deadline ?? 0
        break
      case MSG.doubleEvent:
        this.state.pendingDoubleSeats = payload.pendingSeats || []
        break
      case MSG.playState:
        this.state.phase = 'playing'
        this.state.pendingDoubleSeats = []
        this.state.turnSeat = payload.turnSeat ?? -1
        this.state.deadline = payload.deadline ?? 0
        this.state.lastPlay = payload.lastPlay || null
        this.state.passCount = payload.passCount ?? 0
        this.state.multiplier = payload.multiplier ?? this.state.multiplier
        this.state.handCounts = payload.handCounts || this.state.handCounts
        this.state.actions = payload.actions || []
        break
      case MSG.playEvent:
        if (payload.action === 'play' && Array.isArray(payload.cards)) {
          this.state.playedCards = [...this.state.playedCards, ...payload.cards]
          this.state.passCount = 0
        } else if (payload.action === 'pass') {
          this.state.passCount += 1
        }
        this.state.multiplier = payload.multiplier ?? this.state.multiplier
        break
      case MSG.gameOver:
        this.state.phase = 'settled'
        this.state.settlement = payload
        this.state.actions = []
        this.state.deadline = payload.nextDeadline ?? 0
        break
      case MSG.roomClosed:
        this.clearRoom()
        this.log(`房间关闭：${payload.reason || ''}`)
        break
      case MSG.spectateState: {
        const was = this.state.spectating
        this.state.spectating = Boolean(payload.active)
        if (payload.active) {
          this.state.spectateCode = payload.code || ''
          this.state.roomCode = payload.code || this.state.roomCode
        } else {
          this.state.spectateCode = ''
          if (was) this.state.roomCode = ''
          this.clearSpectate()
        }
        break
      }
      case MSG.syncState:
        this.applySync(payload)
        break
      case MSG.roomList:
        this.roomList = payload.rooms || []
        break
      case MSG.profileState:
        this.profileState = payload
        break
      default:
        break
    }
    this.msgCounts.set(env.type, (this.msgCounts.get(env.type) || 0) + 1)
    this.msgSeq += 1
    this.seen.push({ type: env.type, payload, seq: this.msgSeq })
    if (this.seen.length > 64) this.seen.shift()
    this.bump()
  }

  applySync(payload) {
    const spectator = payload.seat === -1
    this.state.phase = payload.phase || this.state.phase
    this.state.turnSeat = payload.turnSeat ?? -1
    this.state.deadline = payload.deadline ?? 0
    this.state.multiplier = payload.multiplier ?? this.state.multiplier
    this.state.landlordSeat = payload.landlordSeat ?? -1
    this.state.bottomCards = payload.bottomCards || []
    this.state.revealedSeats = payload.revealedSeats || []
    this.state.candidateSeat = payload.candidateSeat ?? -1
    this.state.callCount = payload.callCount ?? 0
    this.state.callCounts = payload.callCounts || []
    this.state.passedSeats = payload.passedSeats || []
    this.state.pendingDoubleSeats = payload.pendingDoubleSeats || []
    this.state.lastPlay = payload.lastPlay || null
    this.state.playedCards = payload.playedCards || this.state.playedCards
    this.state.passCount = payload.passCount ?? 0
    this.state.handCounts = payload.handCounts || this.state.handCounts
    if (spectator) {
      this.state.seat = -1
      this.state.hand = []
      this.state.actions = []
    } else {
      this.state.seat = payload.seat ?? this.state.seat
      this.state.hand = payload.hand || this.state.hand
      this.state.actions = payload.actions || []
    }
  }

  /** 服务端 ack：动作已通过校验并应用，信封与 payload 都带请求号。 */
  recordAck(seq, payload) {
    if (payload.code || payload.error) {
      this.recordError(seq, payload.error && typeof payload.error === 'object' ? payload.error : payload)
      return
    }
    if (seq > 0) this.acked.add(seq)
    this.bump()
  }

  recordError(seq, payload) {
    const err = { code: payload.code || 'ERROR', message: payload.message || '' }
    // 服务端把请求 seq 回写在 payload.seq 里（信封 seq 恒为 0），按它关联。
    if (seq > 0) this.errBySeq.set(seq, err)
    if (err.code === 'AUTH_REQUIRED' || err.code === 'AUTH_EXPIRED') {
      this.token = ''
      this.tokenExpiresAt = 0
      this.authError = new DdzError(err.code, err.message || '登录已过期，请重新登录')
    }
    this.bump()
  }

  seatFrom(seats) {
    if (!Array.isArray(seats) || !this.state.playerId) return -1
    const self = seats.find((seat) => seat.playerId === this.state.playerId)
    return self ? self.seat : -1
  }

  clearRoom() {
    this.state.roomCode = ''
    this.state.roomId = ''
    this.state.phase = ''
    this.state.seat = -1
    this.state.hand = []
    this.state.turnSeat = -1
    this.state.actions = []
    this.state.handCounts = []
    this.state.lastPlay = null
    this.state.settlement = null
  }

  clearSpectate() {
    this.state.spectating = false
    this.state.spectateCode = ''
    if (this.state.seat === -1) {
      this.state.hand = []
      this.state.actions = []
    }
  }

  bump() {
    this.version += 1
    for (const waiter of [...this.waiters]) waiter()
  }

  waitChange(ms) {
    return new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        this.waiters.delete(finish)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, Math.max(0, ms))
      timer.unref?.()
      this.waiters.add(finish)
    })
  }

  // ---- 动作 ----

  send(type, payload) {
    if (!this.ws || this.ws.readyState !== 1) throw new DdzError('NOT_CONNECTED', '尚未连接游戏服')
    this.seq += 1
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type, seq: this.seq, payload }))
    return this.seq
  }

  /**
   * 广播事件（bid/double/play）带 seat，必须对得上才算是我的回执；
   * 其他类型（room_state、room_closed 等）只按类型匹配。
   */
  expectSpecs(expect) {
    const SEATED = new Set([MSG.bidEvent, MSG.doubleEvent, MSG.playEvent])
    return expect.map((name) => {
      const spec = typeof name === 'string' ? { type: name } : name
      if (SEATED.has(spec.type) && spec.match === undefined) {
        return { ...spec, match: (payload) => payload && payload.seat === this.state.seat }
      }
      return spec
    })
  }

  async act(type, payload, { timeoutMs = DEFAULT_ACTION_TIMEOUT, expect = [] } = {}) {
    await this.ensure()
    const specs = this.expectSpecs(expect)
    // seen 是定长缓冲，到上限后长度不再增长；用单调递增的 msgSeq 判断“发出去之后的新消息”。
    const from = this.msgSeq
    const seq = this.send(type, payload)
    let outcome
    try {
      outcome = await this.waitOutcome(seq, from, specs, timeoutMs)
    } finally {
      this.errBySeq.delete(seq)
      this.acked.delete(seq)
    }
    if (outcome.error) throw new DdzError(outcome.error.code, outcome.error.message)
    return { confirmed: outcome.confirmed, state: this.snapshot() }
  }

  waitOutcome(seq, from, specs, ms) {
    return new Promise((resolve) => {
      let done = false
      const finish = (value) => {
        if (done) return
        done = true
        this.waiters.delete(check)
        clearTimeout(timer)
        resolve(value)
      }
      const check = () => {
        const error = this.errBySeq.get(seq)
        if (error) {
          this.errBySeq.delete(seq)
          finish({ error })
          return
        }
        // ack 只说明「请求被接受并应用」，不等于 expect 描述的状态变更已经发生
        // （quick_match 先回 ack、组桌后才发 room_state）。所以有 expect 时忽略 ack。
        if (specs.length > 0) {
          for (const entry of this.seen) {
            if (entry.seq <= from) continue
            const hit = specs.find((spec) => spec.type === entry.type && (spec.match ? spec.match(entry.payload) : true))
            if (hit) {
              finish({ confirmed: true })
              return
            }
          }
          return
        }
        if (this.acked.has(seq) || this.msgSeq > from) {
          this.acked.delete(seq)
          finish({ confirmed: true })
        }
      }
      const timer = setTimeout(() => finish({ confirmed: false }), ms)
      timer.unref?.()
      this.waiters.add(check)
      check()
    })
  }

  // ---- 查询 ----

  snapshot() {
    const s = this.state
    const decisions = decisionsOf(s)
    return {
      account: { email: this.read(this.email), playerId: s.playerId, nickname: s.nickname },
      connected: this.welcomed,
      inRoom: Boolean(s.roomCode) && s.seat >= 0,
      spectating: s.spectating,
      roomCode: s.roomCode || (s.spectating ? s.spectateCode : ''),
      seat: s.seat,
      phase: s.phase,
      turnSeat: s.turnSeat,
      yourTurn: decisions.length > 0,
      actions: decisions,
      deadline: s.deadline,
      multiplier: s.multiplier,
      landlordSeat: s.landlordSeat,
      hand: cards(s.hand),
      handCounts: s.handCounts,
      lastPlay: s.lastPlay,
      bottomCards: cards(s.bottomCards),
      playedCards: cards(s.playedCards),
      revealedSeats: s.revealedSeats,
      passCount: s.passCount,
      candidateSeat: s.candidateSeat,
      callCount: s.callCount,
      pendingDoubleSeats: s.pendingDoubleSeats,
      doubleLevels: s.doubleLevels,
      settlement: s.settlement,
      queueSize: s.queueSize,
    }
  }

  async getState(waitMs = 0) {
    await this.ensure()
    if (waitMs > 0) {
      const before = this.version
      const deadline = Date.now() + Math.min(waitMs, 50_000)
      while (this.version === before && Date.now() < deadline) {
        await this.waitChange(Math.min(250, deadline - Date.now()))
      }
    }
    return this.snapshot()
  }

  async waitTurn(waitMs = 20_000) {
    await this.ensure()
    const deadline = Date.now() + Math.min(waitMs, 50_000)
    while (true) {
      const key = decisionKey(this.state)
      if (decisionsOf(this.state).length > 0 && key !== this.lastDecisionKey) {
        this.lastDecisionKey = key
        return { ...this.snapshot(), reason: 'your_turn' }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        return { ...this.snapshot(), yourTurn: false, reason: 'timeout' }
      }
      await this.waitChange(Math.min(250, remaining))
    }
  }

  /** 加倍：pendingDoubleSeats 里还有我才算窗口开着。 */
  async double(level) {
    await this.ensure()
    const pending = Array.isArray(this.state.pendingDoubleSeats) ? this.state.pendingDoubleSeats : []
    if (!pending.includes(this.state.seat)) {
      throw new DdzError('DOUBLE_NOT_PENDING', '当前不在加倍窗口内，或这一局已经选过加倍')
    }
    return this.act('double', { level }, { timeoutMs: 2_500, expect: ['double_state', 'double_event'] })
  }

  async profile() {
    await this.ensure()
    this.profileState = null
    this.send(MSG.profile, undefined)
    const deadline = Date.now() + 4_000
    while (!this.profileState && Date.now() < deadline) {
      await this.waitChange(100)
    }
    if (!this.profileState) throw new DdzError('PROFILE_TIMEOUT', '获取战绩超时')
    return this.profileState
  }

  async listRooms() {
    await this.ensure()
    this.roomList = null
    this.send(MSG.listRooms, undefined)
    const deadline = Date.now() + 4_000
    while (!this.roomList && Date.now() < deadline) {
      await this.waitChange(100)
    }
    if (!this.roomList) throw new DdzError('ROOM_LIST_TIMEOUT', '获取牌桌列表超时')
    return this.roomList
  }
}

function unique(list) {
  return [...new Set(list)]
}
