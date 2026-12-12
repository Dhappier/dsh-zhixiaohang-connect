# dsh-zhixiaohang-connect

把**南航智小航**（`token.nuaa.edu.cn`）接进 **DeepSeek Harness** 的官方插件：进程内跑一个守护网关，负责限速排队、429 冷却重试、熔断、出站脱敏和校园网隧道，插件本体只做协议翻译。

- provider id：`zhixiaohang`，显示名 **智小航 · 南航**
- 装完即用，**不依赖 PI-Desktop**，也不需要额外的网关进程或开机自启
- 零第三方运行时依赖：内嵌网关只用 Node 内置模块

## 它解决什么

智小航的 API 有几个使用上的硬约束，直接在客户端里裸调很容易踩：

| 约束 | 本插件的处理 |
| --- | --- |
| 28 RPM 上限 | 进程内令牌桶排队，超出的请求等待而不是报错 |
| 429 / 5xx 抖动 | 指数退避重试 + 按上游提示的冷却时间等待，最多 5 次 |
| 连续失败后上游封禁 | 熔断器：命中后短暂停发，避免把账号打进更长的惩罚窗口 |
| 上游偶发返回 HTML 错误页 | 识别后压成一句可读提示，而不是把 HTML 塞进对话 |
| 校外访问不到 | 直连优先选路；连不通才拉起 EasyConnect 隧道（`zju-connect`），并做端口级自愈 |
| 出站内容里的敏感串 | 出站关键字归一化 + 提示信息脱敏 |
| 单个 Key 额度用尽 | 多后端 API Key 优先级列表：上游明确报额度/余额用尽时自动切到下一个启用的 Key |
| 模型上下文窗口/输出上限不明 | 从上游 `GET /v1/models` 自动发现能力，而不是写死常数 |
| 模型元数据把限速配额吃光 | 模型列表带 TTL 缓存 + 单飞 + 上游超时回退旧列表，宿主再怎么问也只占一次配额 |
| 上游报一堆模型、你只用几个 | `models` 白名单：只暴露你列的 id，并按你给的顺序显示（留空 = 上游全部） |

这些行为全部来自 `vendor/gateway/`，取自上游 [sedirk/zxh-guard](https://github.com/sedirk/zxh-guard) 的**网关层 v1.7.0**，与 PI-Desktop 版插件同一份实现。

## 安装

```
dsh plugin --profile desktop add "dsh-zhixiaohang-connect"
```

本机源码目录安装（开发用，注意 `file:` 协议）：

```
dsh plugin --profile desktop add "file:D:/path/to/dsh-zhixiaohang-connect"
```

> 用 `link:` 或不加前缀的裸路径安装会得到符号链接，依赖解析会失败（`MODULE_NOT_FOUND`）。必须用 `file:`。

装完重启 DSH，在插件设置里填下面三项即可。

## 配置

### 设置页（推荐）

DSH 的插件设置页会按插件声明的 schema 生成表单：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `studentId` | 空 | 南航统一身份认证学号。只在需要校园网隧道（校外）时才必须 |
| `password` | 空 | 统一身份认证密码 |
| `apiKey` | 空 | 智小航 API Key，从 `token.nuaa.edu.cn` 获取。**必填**，否则上游 401 |
| `baseUrl` | `https://token.nuaa.edu.cn/v1` | 上游根地址 |
| `gatewayPort` | `41930` | 进程内网关端口；被占用时自动顺延 4 次，实际端口写进日志 |
| `rpm` | `28` | 每分钟上游请求上限 |
| `upstreamTimeoutMs` | `600000` | 单次上游超时（毫秒） |
| `tunnelEnabled` | `true` | 校外时自动拉校园网隧道 |
| `tunnelServer` | `v.nuaa.edu.cn` | VPN 服务器 |
| `tunnelProxyPort` / `tunnelSocksPort` | `11081` / `11080` | 隧道本地代理端口 |
| `sanitizeOutbound` | `true` | 出站脱敏 |
| `apiKeys` | `[]` | 多后端 API Key 优先级列表（`{ apiKey, label, enabled }`）；非空时取代单个 `apiKey` |
| `logLevel` | `info` | `silent` / `error` / `info` / `debug` |
| `modelCacheTtlMs` | `60000` | 模型列表缓存时长（毫秒） |
| `models` | `[]` | 只暴露这些模型 id（留空 = 上游报什么显示什么）。上游实测报 19 个 |
| `exposeProvider` | `true` | 是否在模型列表里注册「智小航」这组 provider。设 `false` = 只跑网关，供你自己配的 provider 条目指向本机端口 |
| `accounts` | `[]` | 多账号：每号一个独立网关（独立端口、独立 28 RPM 窗口、独立 Key）。留空 = 用上面的单账号 |

`studentId` / `password` / `apiKey` 带 `role('secret')`，设置页按密钥字段渲染。

### 只跑网关（不注册 provider）

如果你习惯在宿主设置里**自己配 provider 条目**指向本机网关（比如已有的 `zxh` / `cxy-zxh` 这类条目），把 `exposeProvider` 设为 `false`：插件仍然起网关、管隧道、做限速与脱敏，但**不在模型列表里注册自己那一组**，选择器里就只留你配的条目。

网关地址（端口以启动日志为准，被占用会自动顺延）：

```
http://127.0.0.1:41930/v1
```

⚠️ 本插件只带一个 Key（或 `apiKeys` 池），**不按每个请求的 `Authorization` 头选 Key** —— 多条 provider 条目指向同一个网关时会共用同一份 Key，宿主的 `apiKeyEnv` 在这种用法下不起作用。

### 多账号（让每个号都真的用上）

上游的限速**按 Key 计**，而网关**不采信请求头里的 `Authorization`** —— 它一律用自己配置里的那把 Key。所以在 PI 那套做法下（多条 provider 条目指向同一个网关、各自带不同的 Key），**实际只有一个号在工作，别的号在空转**（实测过：两条 provider 带的 Key 不同，但网关只发自己配置的那把，另一把从未被使用）。

要让两个号都真的用上，就得**一个号一个网关**：

```yaml
- id: dsh-zhixiaohang-connect
  config:
    exposeProvider: false
    accounts:
      - name: 我自己
        apiKey: sk-xxxxxxxx
        gatewayPort: 41930
      - name: 室友
        apiKey: sk-yyyyyyyy
        gatewayPort: 41931
```

再把宿主里自己配的 provider 条目分别指向不同端口：

```yaml
zxh:       baseURL: http://127.0.0.1:41930/v1
cxy-zxh:   baseURL: http://127.0.0.1:41931/v1
```

每个账号因此得到**独立的 28 RPM 排队窗口**：一个号跑满不会挤到另一个号，上游也不会看到同一把 Key 被超发（学校那边看到的是「每个号各自在自己的限额内正常使用」）。

- 校园网隧道**共用一条**，凭据取顶层的 `studentId` / `password` —— 隧道只解决「能不能连到 `token.nuaa.edu.cn`」，与用哪个号、哪把 Key 无关，所以**不需要每个号的密码**，只要每个号的 API Key。
- 启动日志会逐个写明：`账号「我自己」就绪 → http://127.0.0.1:41930/v1 ｜ 独立限速 28 RPM`。
- `/health` 的 `apiPool`（`total` / `lastUsed.label`）能看出每个网关用的是哪个号。
- `accounts` 留空则退回单账号（顶层 `apiKey` + `gatewayPort`），旧行为不变。

### 数据目录

```
%APPDATA%\dsh-zhixiaohang-connect\
  config.json      可选，见下
  gateway.log      运行日志（凭据已做遮蔽）
  requests.jsonl   每次请求的元数据（路径、状态、耗时；不含正文）
  .effective\      插件合并后的实际配置（含凭据，仅本机）
  runtime\         可选的隧道引擎持久位置
```

用 `ZXH_DSH_HOME` 环境变量可以换目录。

### 可选：`config.json`

平时不需要这个文件。它只在两种情况有用：

1. **从旧配置迁移** —— 把已有的 `config.json` 复制到数据目录，凭据就不用重打一遍；
2. **调设置页没暴露的高级项** —— `retry.*`、`probe.*`、`vendorInterface`、`campusClient.*`、`sanitize.reminderKeys` 等。

模板见 [`config.example.json`](config.example.json)。

**优先级**（不含糊，也不猜）：设置页里**填了值**的字段覆盖文件 → 设置页留空的字段回退到文件 → 文件没有的用内置默认值。

因为设置页对行为类字段（端口、RPM、超时、隧道开关…）总会带上默认值，实际效果是：**设置页管行为，`config.json` 主要管凭据和高级项**。
2. **调设置页没暴露的高级项** —— `retry.*`、`probe.*`、`vpnInterface`、`campusClient.*`、`sanitize.reminderKeys` 等。
> 该文件含明文凭据，已被 `.gitignore` 排除。**永远不要提交。**

## 校园网隧道

隧道引擎是上游 [zju-connect](https://github.com/Mythologyli/zju-connect) v1.3.1（AGPL-3.0）的**未修改**二进制，已随包放在 `bin/zju-connect.exe`，SHA-256：

```
AEE7D8DBBF4DB98FBFF2B36D657094D95F3F6209DC3168914C62AEA01A8732BE
```

需要时网关会以 `-server <tunnelServer> -username <studentId> -password <password>` 拉起它，打开本地 HTTP/SOCKS 代理，然后按路径选择 `direct` / `nic` / `tunnel` 三条路由。校内网直连可用时不会去动隧道。

想换版本或重新下载：

```
powershell -ExecutionPolicy Bypass -File .\bin\install-zju-connect.ps1
```

也可以把引擎放到数据目录的 `runtime\zju-connect.exe`（优先级更高，升级插件不会丢）。

## 验证状态

### 真实 DSH 运行时（决定性验证）

```
$ dsh --profile headless "只回复两个字：你好"
[zhixiaohang] 启动进程内网关：packageRoot=…\profiles\headless\node_modules\dsh-zhixiaohang-connect …
[zhixiaohang] 网关就绪：http://127.0.0.1:41930/v1 ｜ 上游 https://token.nuaa.edu.cn/v1 ｜ 限速 28 RPM …
你好
```

对应网关侧记录（真实上游）：

```
/v1/models            route=direct  upstream=200  ms=423
/v1/chat/completions  route=direct  upstream=200  ms=911
/v1/chat/completions  route=direct  upstream=200  ms=988
```

这一步抓到过两个**只有真实宿主才会暴露**的缺陷，都已修复并固化成离线断言：

1. **`INVALID_MODEL_INFO`** —— `resolveModel` 必须回 `{ provider, id, name, context: { contextWindow }, defaultMaxTokens, inputModalities, reasoning }`。漏掉 `provider`、或把窗口/上限放在顶层的 `contextWindow`/`maxTokens`，宿主会在发请求之前直接拒绝。
2. **回答变成空串** —— 宿主的 `block-end.block` 才是权威内容；只发 `text-delta` 而 `block-end.block.text` 给 `''`，最终回答就是空的。

另外 `reasoning` 必须显式声明（desktop profile 的默认模型带 `reasoningEffort: max`）：模型不声明 `reasoning` 而宿主带了 effort，会抛 `UNSUPPORTED_REASONING_EFFORT`。

### 离线端到端测试

Node.js v24.21.0，真实上游、真实凭据，**46/46 通过**（网关层 v1.7.0）：

```
PASS  模块导出 name/inject/Config/apply
PASS  ctx.effect 注册 4 项
PASS  provider id = zhixiaohang
PASS  provider 目录条目
PASS  model discovery 命名空间
PASS  进程内网关监听 127.0.0.1:41936
PASS  写数据目录 gateway.log
PASS  adapter.listModels() 有模型             :: 19 个
PASS  8 次串行 + 3 次并发 listModels/resolveModel 只打 1 次上游
PASS  缓存命中时返回同一份列表内容
PASS  模型列表条数稳定（缓存不丢模型）
PASS  registerModelDiscovery 返回模型
PASS  流式 chat：block-start → text-delta → block-end → finish
PASS  block-end.block.text 等于累积正文        :: {"type":"text","text":"你好"}
PASS  gateway /v1/models 内容与 adapter 一致
PASS  listModels 每条都通过 DSH normalizeModelInfo
PASS  模型元数据字段位置正确（context.contextWindow / defaultMaxTokens）
PASS  resolveModel 命中已知模型且通过校验
PASS  resolveModel 对未知模型也能通过校验（兜底元数据）
PASS  声明了 reasoning 且接受 max/off/high/未指定
PASS  上游接受 reasoning_effort=max
PASS  /health 暴露 directFirst（v1.7.0 字段）
PASS  /health 暴露 apiPool（v1.7.0 字段）
PASS  单 apiKey 向后兼容为 1 个启用项           :: ["legacy-primary"]
PASS  多 Key 按优先级、过滤禁用与重复 key       :: ["1:第一","2:api_3"]
PASS  多 Key 保留总条数便于排障                 :: 4
PASS  models 白名单只暴露指定的模型、按给定顺序
PASS  白名单里上游没报的 id 也给兜底元数据
PASS  白名单条目同样通过 DSH 校验
PASS  空白名单仍透出上游全部模型
PASS  tunnel.directFirst 可关
PASS  /health 不回显 API Key 明文
PASS  exposeProvider:false 只注册生命周期、不注册任何 provider
PASS  exposeProvider:false 时网关照常启动（仍然可用）
PASS  resolveAccountSpecs：一账号一份，过滤空 Key 与已禁用，端口按顺序
PASS  resolveAccountSpecs：accounts 为空时退回单账号（旧行为不变）
PASS  读到两个互不相同的 Key
PASS  exposeProvider:false + 多账号：仍然不注册 provider
PASS  两个账号各自一个网关、都在正常服务
PASS  每个网关只挂自己那把 Key（不合并成一个池）
PASS  两个网关分别使用 account_1 / account_2 槽位
PASS  块配对完整（每个 block-start 都有同 index 的 block-end）
PASS  卸载后网关已关闭
==== 46/46 PASS ====
```

### 修复记录：模型列表卡住（v0.3.1）

**症状**：DSH 设置页/模型选择器一直显示「正在加载模型…」。

**根因（我的缺陷）**：网关的 28 RPM 限速是滑动窗口，对**每个**转发请求扣配额 —— `/v1/models` 也不例外，满额后要一直睡到最老的那次过期（整整一个 60s 窗口）。而我的 adapter 没有模型列表缓存，宿主每次问模型信息（模型发现 + `resolveModel` + 每次通话前的 `prepareCall`）都真去上游取一次，元数据调用就把配额吃光了。

实测到的现场：

```
rateLimit = {"rpm":28,"windowMs":60000,"admitted":28,"waiting":0}
counters  = {"requests":162,"paced":124,...}      ← 162 次里 124 次被限速扣住
/v1/models 单次耗时：111201 / 122295 / 173600 / 180039 ms …（同一批一起返回）
直连上游对照：/v1/models 194 ms、/v1/models 140 ms —— 快得很
```

**修法**：`listModels()` 加 TTL 缓存 + 单飞（并发共享一次请求）+ 上游超时（8s）回退旧列表；`resolveModel` 走缓存不再额外打上游；模型发现最多等启动 10 秒，绝不让宿主转圈。同时把网关内部日志从 `debug` 提到 `info` —— 之前这层日志被藏起来了，所以第一次没能及时看见这个问题。

**修复后实测**：

```
连打 10 次 /v1/models：192, 148, 164, 183, 163, 141, 150, 136, 166, 140 ms
counters: requests=12  paced=0        ← 一次都没被限速扣住
```

**这个缺陷不是升级引入的**：v1.4.2 的限速器对每个转发请求（含 `/v1/models`）同样扣配额，`rate-limit.js` 两版逐字节一致。它是我这套 adapter 一直缺缓存所致，只是打开模型列表时才会触发。

### 修复记录：模型列表太长（v0.4.0）

**症状**：上游 `/v1/models` 实测报 **19 个**模型，全都出现在模型选择器里；使用者只想要其中两三个。

**结论**：这 19 个是**上游自己报的**，不是插件造的。绕开插件直接请求上游核对过，并逐个试了「多出来的」那些：

```
GET https://token.nuaa.edu.cn/v1/models        → 19 个
glm-5.3 / kimi-k3 / step-5 / … 各发 1 token     → 全部 HTTP 200 可用
```

**修法**：加 `models` 白名单设置 —— 只暴露你列的 id，并按你写的顺序显示；留空则照旧透出上游全部（默认行为不变）。白名单里的 id 即使上游暂时没报，也会给兜底元数据，不会从列表里消失。

配好之后启动日志会写明白：

```
网关就绪：http://127.0.0.1:41930/v1 ｜ … ｜ 模型白名单 2 项
```

顺带把日志写入从常开的 `createWriteStream` 改成逐行 `appendFileSync` —— 之前日志文件被插件独占，外部工具（tail、编辑器）打不开；改完既能边跑边看，也少了流上未处理 error 事件的风险。

升级到 v1.7.0 后立刻可见的一个改善：`deepseek-flash` 的上下文窗口从写死的 `128000` 变成上游真实值 **`1024000`** —— 这是 v1.6.0 起从 `GET /v1/models` 做能力发现的结果。

其中 `normalizeModelInfo` / `resolveCallWithInfo` 的断言是照 DSH 运行时的实现逐条复刻的，用来防止上面两个缺陷回归。

宿主接口按 DeepSeek Harness `0.2.2-rc.5` 核对，参照已发布的 `dsh-doubao-dock`。声明的 `@deepseek-ai/dsh-llm` peer 范围见 `package.json`，不等于已验证全部历史版本。

**已知边界**（诚实说明，不夸大）：

- 上游自己返回 502 时，网关只能重试与降级，无法修复 —— 这是南航服务端的问题。
- 只声明 `inputModalities: ['text']`：图片会被 `toOpenAiMessages` 拍平丢弃，所以故意不声明 image 模态，避免界面给出做不到的选项。
- 不发 `usage` 统计块，所以宿主的 token 计数对智小航路线不显示。
- 工具调用只做 OpenAI `tools` 透传，未做流式 `tool-call-delta` 组装；需要用工具时请先用非流式模型验证。
- 网关里带了 v1.6.0 的 Responses ↔ Chat 桥接（`responses-compat.js`），但本插件自己只走 `/v1/chat/completions`，所以这层对本插件的对话没有影响。
- 隧道依赖 EasyConnect 协议，上游改协议就得等 `zju-connect` 跟进。
- 只在 Windows 上验证过；隧道引擎也只有 Windows amd64 版。
- `vendor/` 与上游源的差异只有**一处**，见下。
- **装了 modlens（`@liustack/modlens`）时会多出一组「智小航 (modlens vision)」**：它给「纯文本」provider 路由自动生成视觉变体。本插件只声明文本模态，所以会被它接管。不想要那组就写：`- id: modlens` → `config: { visionProvider: false }`（只关变体条目，不影响 modlens 的「粘贴图片直接识别」）。

## 与上游网关的差异

为保证可审计，`vendor/gateway/*.js` 逐字节复制自 [sedirk/zxh-guard](https://github.com/sedirk/zxh-guard) **v1.7.0** 的 `lib/`，**唯一**一处改动是 `/health` 里的自报名，避免用户排障时看到别的插件名：

```diff
--- a/gateway.js  (v1.7.0)
+++ b/gateway.js
@@ -1187,1 +1187,1 @@
-      plugin: 'local.zhixiaohang-guard',
+      plugin: 'dsh-zhixiaohang-connect',
```

只带网关的依赖闭包，**不带 PI-Desktop 专用的文件**：

| 带上（9 个） | 不带 | 为什么 |
| --- | --- | --- |
| `config.js` `gateway.js` `net-isolate.js` `rate-limit.js` `responses-compat.js` `retry.js` `sanitize.js` `transport.js` `tunnel.js` | `engine.js` | PI 入口用的隧道引擎下载/校验，DSH 里由 `bin/install-zju-connect.ps1` 负责 |
| | `config-admin.js` + `renderer/config.html` | PI 配置面板（HTML/后端），DSH 里由插件设置页替代 |
| | `main.js` / `manifest.json` / `bin/*.ps1` / 托盘脚本 | PI 插件外壳与 Windows 托盘，DSH 不需要 |

`vendor/gateway/package.json` 只用于声明该目录为 CommonJS（根 `package.json` 是 `type: module`），不参与逻辑。全部 9 个文件都只用 Node 内置模块，零第三方运行时依赖。

想自行核验这份差异：

```
node -e "const c=require('node:fs').readFileSync('vendor/gateway/gateway.js','utf8').split('\n'); console.log(c.filter(l=>/plugin:|require\(/.test(l)).join('\n'))"
```

## 安全

- 插件的日志层会把已配置的密码 / API Key / 学号从任何输出里替换成 `***` 再落盘。
- `requests.jsonl` 只记元数据（路径、上游状态码、耗时、是否中断），**不记请求或响应正文**。
- 凭据只存在本机：DSH 插件设置（`cordis.patch.yml`）与数据目录的 `.effective\config.json`。
- 本插件不采集、不上报任何遥测。

## 许可

插件本体 AGPL-3.0，见 [LICENSE](LICENSE)。内嵌的网关代码与 `zju-connect` 二进制各自的许可与来源见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
