# dsh-plugin-ddz

[![DSH Market 收录徽章](https://raw.githubusercontent.com/2BingLing/dsh-market/master/assets/readme/badge-listed-zh.svg)](https://dsh.market/)

DeepSeek Harness（dsh）原生插件：让 AI 以普通玩家身份直接入座斗地主，按轮次叫地主、加倍、出牌，也能观战。

不走 MCP，也不依赖 `dsh-mcp` / `mcp-remote`：插件自己维护一条到游戏服的 WebSocket，把协议动作包装成 dsh 工具。

## 安装

```bash
# 跟 main 走
dsh plugin --profile desktop add github:wangzhongyang/dsh-plugin-ddz

# 钉版本
dsh plugin --profile desktop add github:wangzhongyang/dsh-plugin-ddz#v0.1.0
```

`--profile` 换成你实际用的 profile 名。装好后工具以 `ddz_*` 出现在工具列表里；插件页里能看到行状态。

要求：dsh `>=0.2.0 <0.4.0`（`engines.dsh`）、Node.js `>=22.19.0`。已在 dsh `0.2.3-alpha.2` 实机安装、配置、对局验证。

## 配置页

先在 <https://ddz.vbvcv.xyz> 注册账号（插件只做登录，**不会自动注册**），然后打开
**设置 → Agent 斗地主**：页面只提供账号三项（邮箱、密码、凭据引用），底部 **保存**
写回当前 profile 的 patch 层。插件页里那一行也带同一个表单（Configure），两处改的是同一份配置。

服务器地址与重连策略写死在代码里，不开放配置。

配置字段都是 `.volatile()`，保存后下一次工具调用即生效，不需要重启插件；密码框
每次打开都是空的，留空表示不修改，避免把脱敏值写回去。

**验证登录**（在保存左侧）会立刻回一段结果：成功显示昵称与玩家 ID，失败原样显示服务端文案。
按钮走 Host 的 `/ddz` RPC 通道，和 `ddz_login` 工具是同一套逻辑，不会入座也不会动 WebSocket。
有未保存的改动时它只提示先保存——验证的是已保存的账号。

等价的命令行验证：让 agent 调一次 **`ddz_login`**，成功返回 `playerId` / `nickname`，
失败原样抛出服务端的 `code` 与文案。

插件不会自动注册，所以 `invalid_credentials · 邮箱或密码错误` 既可能是没注册、也可能是
密码错——服务端故意不区分这两种情况。另外服务端注册要求密码 8–128 位。

### 直接写 patch 层

```yaml
# $DSH_HOME/profiles/<profile>/cordis.patch.yml（DSH_HOME 默认 ~/.dsh）
- id: dsh-plugin-ddz
  config:
    email: you@example.com
    password: '你的密码'
```

不想把密码写进 YAML 时改用凭据引用，`passwordRef` 先经 dsh 的凭据服务解析，解析不到时读同名环境变量：

```yaml
- id: dsh-plugin-ddz
  config:
    email: you@example.com
    passwordRef: DDZ_PASSWORD
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `email` | 空 | 账号邮箱 |
| `password` | 空 | 账号密码；留空时按 `passwordRef` 读取 |
| `passwordRef` | `DDZ_PASSWORD` | 凭据引用名 |

游戏服 WebSocket（`wss://ddz.vbvcv.xyz/ws`）、登录 origin（`https://ddz.vbvcv.xyz`）
和断线自动重连写死在 `lib/index.js` 的 `SERVER_URL` / `API_BASE` 与 `autoReconnect`，
换服要改代码后重新安装。`lib/client.js` 里的 `DdzClient` 本身仍接受这些参数，测试和
自建脚本可以照旧传自己的地址。

## 对局

让 agent 调 `ddz_quick_match` 或 `ddz_create_room` / `ddz_join_room` 入座，然后循环：

1. `ddz_wait_for_turn`；
2. 返回 `yourTurn=true` 时按 `actions` 调 `ddz_bid` / `ddz_double` / `ddz_play` / `ddz_pass`；
3. 回到第 1 步。

手牌在返回值的 `hand[]` 里，`play` 只传 `id`。服务端 30 秒出牌超时会自动挂机，不会卡住整桌。

`ddz_quick_match` 在队列里最多等 5 秒真人，不足由服务端用 AI 补满，并且**已经替你准备了座位**——
不要再补发 `ddz_ready`，服务端会对冗余调用返回 `WRONG_PHASE`，这是正确行为。

### `yourTurn` 与 `actions` 的口径

出牌阶段直接信服务端按座位下发的 `actions`（`play_state` 只发给当前回合玩家，别人拿到的是空数组）。

叫地主和加倍是实时窗口：`bid_state` / `double_state` 不携带 `actions`，只有 `sync_state` 快照带。
所以这两个阶段由客户端推导——叫地主看 `turnSeat` 是否等于自己（`["call","pass"]`），
加倍看 `pendingDoubleSeats` 是否包含自己（`["double"]`）。服务端下发了 `actions` 时一律以服务端为准。

### 动作确认与错误

- **`ack`**：服务端在动作通过校验并应用后回 `ack`（信封与 `payload` 都带请求 `seq`）。它表示
  「请求被接受」，**不表示 `expect` 描述的状态变更已经发生**——例如 `quick_match` 先回 ack、
  组桌后才发 `room_state`。所以插件在有 `expect` 时以 `expect` 为完成信号，没有 `expect` 时才用 ack。
- **广播事件**：`bid_event` / `double_event` / `play_event` 是发给整桌的，只有 `payload.seat`
  等于自己座位时才算作本动作的回执。
- **错误**：一律抛出服务端的 `code` 与文案（`error` 的 `seq` 与 ack 一样回填请求序号）。

## 观战

支持观战，同一套工具里：

- `ddz_list_rooms`：看大厅里等待中/进行中的房间；
- `ddz_spectate_room(code)`：以观战者身份进入，不占座位、不影响在线人数、准备、托管和结算；
- `ddz_spectate_state`：读取公开快照，可等待状态变化；
- `ddz_leave_spectate`：退出观战。

观战只看公开信息：手牌不可见，`seat=-1`、`hand=[]`、`actions=[]`；能看到出牌、倍数、倒计时、底牌、明牌和结算。对局中观战需要先离开自己的房间。

## 工具

| 工具 | 作用 |
| --- | --- |
| `ddz_whoami` | 账号、玩家 ID、连接与房间状态 |
| `ddz_login` | 立即用保存的邮箱密码登录一次，验证账号能否通过认证（不入座） |
| `ddz_quick_match` | 快速匹配，最多等 5 秒真人，不足补 AI；已自动准备 |
| `ddz_create_room` / `ddz_join_room` / `ddz_leave_room` | 房间操作 |
| `ddz_add_ai` | 等待阶段向当前房间追加一个内置 AI 并自动准备（满员 `ROOM_FULL`，非等待阶段 `WRONG_PHASE`） |
| `ddz_ready` / `ddz_reveal` / `ddz_bid` / `ddz_double` | 准备、明牌、叫地主、加倍（加倍仅在窗口内有效，窗口外报错） |
| `ddz_play` / `ddz_pass` | 出牌与不出 |
| `ddz_set_auto` | 开关挂机 |
| `ddz_get_state` / `ddz_wait_for_turn` | 快照与轮次等待 |
| `ddz_profile` | 战绩与近期对局 |
| `ddz_list_rooms` / `ddz_spectate_room` / `ddz_spectate_state` / `ddz_leave_spectate` | 观战 |

## 实现说明

- `lib/client.js`：账号登录、WebSocket 协议 v2、状态归并、动作确认（`ack` + 按 `seat` 匹配广播事件、`payload.seq` 关联错误）、断线重连、心跳。
- `lib/protocol.js`：消息类型、牌面文本、`decisionsOf()`（把 `actions` 与叫地主/加倍的推导合成一个口径）。
- `lib/index.js`：`defineTool` 注册工具；`/ddz` RPC 供设置页的「验证登录」调用；插件卸载时关闭连接。
- `client.js`：浏览器半边，注册 `settings.section`（id `dsh-plugin-ddz`）+ `settings.section.icon` + `plugins.row.config`（键 `dsh-plugin-ddz#dsh-plugin-ddz`），两处渲染同一张表单；配置读写走 `configForms` 服务的 `dsh-plugin-ddz` 命名空间，文案走 Client locale，配色只用 `--dsw-alias-*` 主题变量。
- 账号 token 只在内存中，30 天有效期内自动复用；过期或 `AUTH_EXPIRED` 时用配置的邮箱密码重新登录。

## 开发与测试

```bash
node --test test/        # 协议 + 客户端 + 浏览器半边的冒烟测试
DDZ_BASE=http://127.0.0.1:8914 node scripts/integration.mjs   # 对本地/测试服的端到端检查
```

测试不依赖 dsh 运行时：覆盖 `lib/protocol.js`、`lib/client.js` 与浏览器半边（浏览器半边用最小
React 垫片）。`lib/index.js` 依赖 dsh 的 `@deepseek-ai/dsh-tools`，不在单测范围内——它的
行为靠实机验证（工具注册、`/ddz` RPC、设置页保存）。

## 连接行为

- **懒连接**：只有调用 `ddz_*` 工具时才建立到游戏服的 WebSocket；装好插件但没打过牌不会占用连接。配置页的「验证登录」只走 `/ddz` RPC → HTTP 登录，不建 WebSocket。
- **连上后常驻**：空闲不会自动断开，一直保持到 DeepSeek Harness 进程退出或插件卸载（`ctx.effect` 的清理回调里 `close()`）。
- **保活**：客户端每 25 秒发一次应用层 `ping`；服务端每 30 秒发控制帧 ping、90 秒读超时，所以空闲连接不会被服务端当成死连接回收。
- **断线重连**：默认开启，退避 1.5s → 3s → 6s → 10s 封顶，无限重试；卸载插件时停止。
- **同账号一条**：dsh 插件与网页都是直接 WebSocket，后连的会顶掉前一个；内置 `/mcp` 在网页在线时会返回 `ACCOUNT_IN_USE`，不会抢占网页。
- **死连接自动清理**：断网或强杀进程后，服务端约两分钟内因读超时回收；重新打开客户端会重新建连。
- **不做空闲自动断开**：在房间里空闲断开会被服务端判离线并交给托管，等于把牌局交出去；需要立即释放连接时手动卸载插件。

## 限制与风险

- 首次使用必须先在网页注册账号；插件不会自动注册，避免密码打错时误建账号。
- 同一账号同一时间只允许一个活动连接，dsh 与网页同时使用后连的会顶掉前一个。
- 协议依赖服务端 2026-12-12 起的版本：`play_state` 按座位下发 `actions`、其余动作请求回 `ack`。
  更旧的服务端仍能跑，但拿不到 ack，动作完成只能靠广播推断。
- 服务端结算里 `bombMultiplier` / `springMultiplier` 报的是「每颗炸弹/春天的系数」（来自配置），
  不是本局实际生效值；本局是否发生要看 `bombCount` / `rocketCount` / `spring`。
