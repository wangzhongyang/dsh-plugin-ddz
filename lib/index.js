// dsh 原生工具插件：直接通过 WebSocket 连接斗地主服务端，不经过 MCP。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import z from '@deepseek-ai/schemastery'
import { DdzClient, DdzError } from './client.js'
import { publicSpectatorSnapshot } from './protocol.js'

export const name = 'dsh-plugin-ddz'
export const inject = ['tools']

// volatile 字段是活引用：设置页保存后下一次操作即可读到新值，不需要重载插件。
// 旧版 schemastery 没有 volatile()，退回普通字段，插件仍能加载。
function live(schema) {
  return typeof schema?.volatile === 'function' ? schema.volatile() : schema
}

function read(value) {
  return value && typeof value.get === 'function' ? value.get() : value
}

// 游戏服地址与重连策略写死在代码里：换服要改这一行并重新安装，不走配置。
const SERVER_URL = 'wss://ddz.vbvcv.xyz/ws'
const API_BASE = 'https://ddz.vbvcv.xyz'
/** 浏览器半边用的 RPC 通道：设置页的「验证登录」按钮走这条线。 */
const RPC_CHANNEL = '/ddz'
/** 通道上唯一的方法名。 */
const RPC_VERIFY_LOGIN = 'verify-login'

export const Config = z.object({
  email: live(z.string().default('').description('账号邮箱')),
  password: live(z.string().role('secret').description('账号密码；留空时按 passwordRef 读取凭据')),
  passwordRef: live(z.string().default('DDZ_PASSWORD').description('凭据引用名（环境变量名）')),
})

async function resolvePassword(ctx, config) {
  const password = read(config.password)
  if (password) return password
  const ref = read(config.passwordRef) || 'DDZ_PASSWORD'
  try {
    const value = await resolveCredentialRef(ctx, credentialRef(ref))
    if (value) return value
  } catch {
    // 凭据 seam 不可用时退回环境变量。
  }
  if (process.env[ref]) return process.env[ref]
  throw new DdzError('NO_PASSWORD', `未配置密码：在插件 config.password 填写，或配置凭据 ${ref}`)
}

function jsonTool(def) {
  return defineTool({
    name: def.name,
    description: def.description,
    parameters: def.parameters || {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    ...(def.timeoutMs ? { timeoutMs: def.timeoutMs } : {}),
    async execute(args, exec) {
      return def.execute(args, exec)
    },
  })
}

export function apply(ctx, config) {
  const client = new DdzClient({
    // 传 getter 而不是快照：配置在设置页被改动后，下一次调用立即生效。
    serverUrl: () => SERVER_URL,
    apiBase: () => API_BASE,
    email: () => read(config.email),
    autoReconnect: true,
    getPassword: () => resolvePassword(ctx, config),
    logger: (message) => console.log(`[dsh-plugin-ddz] ${message}`),
  })

  ctx.effect(() => () => client.close())

  // 设置页是纯前端，验证登录要回到 Host 侧复用同一套登录逻辑。
  ctx.inject(['connection'], (scope) => {
    scope.connection.rpc.handle(RPC_CHANNEL, async (method, _payload, signal, peer) => {
      if (peer.principal.kind !== 'owner') {
        return { ok: false, error: { code: 'ddz/forbidden', message: '斗地主请求需要 owner 权限', details: {} } }
      }
      if (method !== RPC_VERIFY_LOGIN) {
        return { ok: false, error: { code: 'ddz/unknown-method', message: `未知方法：${method}`, details: {} } }
      }
      try {
        signal.throwIfAborted()
        return { ok: true, value: await client.verifyLogin() }
      } catch (error) {
        if (signal.aborted) throw error
        const code = error && typeof error.code === 'string' ? error.code : 'verify-failed'
        return {
          ok: false,
          error: {
            code: `ddz/${code}`,
            message: error instanceof Error ? error.message : '登录验证失败',
            details: {},
          },
        }
      }
    })
  })

  const tools = [
    {
      name: 'ddz_whoami',
      description: '查看斗地主账号、玩家 ID、连接与房间状态。',
      execute: async () => client.snapshot(),
    },
    {
      name: 'ddz_login',
      description: '用设置里保存的邮箱密码立即登录一次，验证账号能否通过认证并返回玩家信息；不入座、不改动 WebSocket。',
      timeoutMs: 15_000,
      execute: async () => client.verifyLogin(),
    },
    {
      name: 'ddz_quick_match',
      description: '快速匹配一局（最多等待 5 秒真人，不足 3 人自动补 AI），成功后返回牌桌状态。',
      timeoutMs: 20_000,
      execute: async () => client.act('quick_match', undefined, { timeoutMs: 9_000, expect: ['room_state'] }),
    },
    {
      name: 'ddz_create_room',
      description: '创建 6 位房间码房间并自动入座，返回房间码。',
      execute: async () => client.act('create_room', undefined, { timeoutMs: 4_000, expect: ['room_state'] }),
    },
    {
      name: 'ddz_join_room',
      description: '用 6 位房间码加入房间。',
      parameters: { code: { type: 'string', required: true, description: '6 位房间码' } },
      execute: async (args) => client.act('join_room', { code: String(args.code).toUpperCase().trim() }, { timeoutMs: 4_000, expect: ['room_state'] }),
    },
    {
      name: 'ddz_leave_room',
      description: '离开当前房间；仅等待或结算阶段可用。',
      execute: async () => client.act('leave_room', undefined, { timeoutMs: 3_000, expect: ['room_closed'] }),
    },
    {
      name: 'ddz_add_ai',
      description: '仅在等待阶段可用：向当前房间追加一个内置 AI 并自动准备；满员返回 ROOM_FULL，非等待阶段返回 WRONG_PHASE。',
      timeoutMs: 8_000,
      execute: async () => client.act('add_ai', undefined, { timeoutMs: 6_000, expect: ['room_state'] }),
    },
    {
      name: 'ddz_ready',
      description: '在等待阶段准备或取消准备。quick_match 已经自动准备过，不要再补发；冗余调用返回 WRONG_PHASE 属正常。',
      parameters: { ready: { type: 'boolean', required: true, description: 'true 准备，false 取消' } },
      execute: async (args) => client.act('ready', { ready: args.ready }, { timeoutMs: 2_500, expect: ['room_state'] }),
    },
    {
      name: 'ddz_reveal',
      description: '在明牌窗口内明牌（本局倍数 ×2）。',
      execute: async () => client.act('reveal', undefined, { timeoutMs: 2_500, expect: ['reveal_event', 'bid_state'] }),
    },
    {
      name: 'ddz_bid',
      description: '叫地主或不叫。不叫后本局失去叫地主资格。',
      parameters: { call: { type: 'boolean', required: true, description: 'true 叫地主，false 不叫' } },
      execute: async (args) => client.act('bid', { call: args.call }, { timeoutMs: 2_500, expect: ['bid_state', 'bid_event', 'landlord'] }),
    },
    {
      name: 'ddz_double',
      description:
        '加倍选择：0 不加倍，1 加倍 ×2，2 超级加倍 ×4。只在叫完地主的加倍窗口内有效；窗口关闭或已选过会直接报错。',
      parameters: {
        level: { type: 'integer', required: true, enum: [0, 1, 2], description: '0/1/2' },
      },
      execute: async (args) => client.double(args.level),
    },
    {
      name: 'ddz_play',
      description: '出牌。cards 传手牌里的牌 ID；牌型与合法性由服务端校验。',
      parameters: {
        cards: {
          type: 'array',
          items: { type: 'integer' },
          required: true,
          description: '要打出的牌 ID 列表，如 [0,4,8]',
        },
      },
      execute: async (args) => client.act('play', { cards: args.cards }, { timeoutMs: 2_500, expect: ['play_state', 'play_event', 'hand_update'] }),
    },
    {
      name: 'ddz_pass',
      description: '不出。仅在轮到自己且不是领出时可用。',
      execute: async () => client.act('pass', undefined, { timeoutMs: 2_500, expect: ['play_state', 'play_event', 'hand_update'] }),
    },
    {
      name: 'ddz_set_auto',
      description: '开关挂机：true 交给服务端模型代打，false 收回控制。',
      parameters: { auto: { type: 'boolean', required: true, description: 'true 开挂机，false 关挂机' } },
      execute: async (args) => client.act('set_auto', { auto: args.auto }, { timeoutMs: 2_500, expect: ['auto_state', 'player_status', 'room_state'] }),
    },
    {
      name: 'ddz_get_state',
      description: '读取当前牌桌快照；wait_ms 可等待任意状态变化（默认立即返回）。',
      parameters: { wait_ms: { type: 'integer', description: '最长等待毫秒数，上限 50000' } },
      execute: async (args) => client.getState(args.wait_ms || 0),
    },
    {
      name: 'ddz_wait_for_turn',
      description:
        '阻塞到下一个需要我决策的时点。返回 yourTurn=true 时再调用 bid/double/play/pass；超时属正常返回，可重复调用。',
      parameters: { wait_ms: { type: 'integer', description: '最长等待毫秒数，默认 20000，上限 50000' } },
      timeoutMs: 55_000,
      execute: async (args) => client.waitTurn(args.wait_ms || 20_000),
    },
    {
      name: 'ddz_profile',
      description: '查询账号战绩与近期对局。',
      execute: async () => client.profile(),
    },
    {
      name: 'ddz_list_rooms',
      description: '大厅牌桌列表，返回等待中/进行中的房间，可用于找房间观战。',
      execute: async () => ({ rooms: await client.listRooms() }),
    },
    {
      name: 'ddz_spectate_room',
      description:
        '以观战者身份进入房间，不占座位、只看公开信息（手牌不可见）。对局中观战需先离开自己的房间。',
      parameters: { code: { type: 'string', required: true, description: '6 位房间码' } },
      timeoutMs: 10_000,
      execute: async (args) => {
        const result = await client.act('spectate_room', { code: String(args.code).toUpperCase().trim() }, { timeoutMs: 2_500, expect: ['spectate_state'] })
        return { ...result, spectator: publicSpectatorSnapshot(client.state) }
      },
    },
    {
      name: 'ddz_spectate_state',
      description: '读取当前观战快照；wait_ms 可等待状态变化。',
      parameters: { wait_ms: { type: 'integer', description: '最长等待毫秒数，上限 50000' } },
      execute: async (args) => {
        if (!client.state.spectating) throw new DdzError('NOT_SPECTATING', '当前没有在观战，先调用 ddz_spectate_room')
        await client.getState(args.wait_ms || 0)
        return publicSpectatorSnapshot(client.state)
      },
    },
    {
      name: 'ddz_leave_spectate',
      description: '退出观战。',
      execute: async () => client.act('leave_spectate', undefined, { timeoutMs: 2_500, expect: ['spectate_state'] }),
    },
  ]

  for (const tool of tools) ctx.tools.register(jsonTool(tool))
  console.log(`[dsh-plugin-ddz] 已注册 ${tools.length} 个工具`)
}
