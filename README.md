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
| 多个号「谁还有额度、几点重置」 | 实时额度快照（上游 `GET /v1/me`）+ 每 Key 独立 28 RPM：按周期额度选号，拥挤时在同层分流（v0.10.0 起可在设置页开关） |
| 模型上下文窗口/输出上限不明 | 从上游 `GET /v1/models` 自动发现能力，而不是写死常数 |
| 模型元数据把限速配额吃光 | 模型列表带 TTL 缓存 + 单飞 + 上游超时回退旧列表，宿主再怎么问也只占一次配额 |
| 上游报一堆模型、你只用几个 | `models` 白名单：只暴露你列的 id，并按你给的顺序显示（留空 = 上游全部） |

这些行为全部来自 `vendor/gateway/`，取自上游 [sedirk/zxh-guard](https://github.com/sedirk/zxh-guard) 的**网关层 v1.9.2**，与 PI-Desktop 版插件同一份实现。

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

### 改代码后怎么生效

`file:` 安装是**拷贝**进 profile 的，所以改完源码还要同步一次，然后重启 DSH。仓库自带两步脚本：

```powershell
cd D:\工作文件夹\dsh-zhixiaohang-connect
node scripts/check.mjs          # ① 静态闸门：清单 JSON、编码、语法
node scripts/sync.mjs           # ② 全绿才同步，逐文件 sha256 复核
# ③ 重启 DSH
node scripts/check.mjs --installed   # ④ 复核「源码 ↔ 安装目录」逐字节一致
```

`sync.mjs` 会用 `DSH_PROFILE_DIR` 找到安装目录；也可以 `--to <目录>` 指定、`--dry-run` 只看要改什么。
只想手工拷贝也行，但**别用 PowerShell 的 `-replace` + `Set-Content` 重写**任何源文件 —— UTF-8 中文和 JSON 引号会被它改坏（详见「稳定性与自检」里的那次事故）。

只改前端（`client.js`）也要重启：Web 侧模块在 DSH 启动时一次性装载。不重启只会看到旧页面，改动“没生效”多半是这一步。

## 稳定性与自检（一劳永逸的那部分）

这类插件的失败模式很不友好：**代码写错一点，宿主会在装载阶段就放弃整个包**，于是左侧栏那一页、设置里的「智小航」页、网关端口一起消失，看日志只说「插件加载失败」。所以仓库把「改完不出事」做成常设防线，而不是每次手敲命令。

### 三道防线

| 防线 | 位置 | 它挡住什么 |
| --- | --- | --- |
| 静态闸门 | `node scripts/check.mjs`（`npm run check`） | `package.json` 非法 JSON / 缺 `main`、`exports`、`dsh.bundle.patch`；文件带 BOM；UTF-8 中文被写成 GBK 乱码；JS 语法错误；`config.example.json` 坏掉 |
| 一键同步 | `node scripts/sync.mjs`（`npm run sync`） | 只拷一半的源码（手工 `Copy-Item` 漏文件）；把坏文件拷进安装目录；落地后 `package.json` 解析失败 |
| 启动诊断 | 插件启动日志 + `/api/status.providerScan` | 「额度条不认识号」这类问题：日志直接写明认号表来源（`pi-ai` / `scan-all` / `patch-file`）、每条 provider 指向哪个端口、每个账号最后绑到哪个 provider |

另外 `node scripts/check.mjs --installed` 会把「源码」和「profile 里那份安装副本」逐文件比 sha256 —— 两边不一致正是「我改了但没生效」的最常见原因。

### 那次事故（为什么这些东西存在）

起因是批量改版本号时用了 `(Get-Content -Raw) -replace ... | Set-Content -Encoding utf8`：`package.json` 里的中文被写成乱码、还吃掉一个引号，文件成了非法 JSON。宿主解析这个包直接失败，**插件整页消失**（不是操作顺序、不是 profile 问题）。修好清单后一切自己回来了。

由此定下的纪律：**改源码只用编辑工具（write / edit），不要用 shell 管道重写文件**；改完先跑闸门，再同步，再重启。

### 出事后怎么恢复（30 秒流程）

```powershell
cd D:\工作文件夹\dsh-zhixiaohang-connect
node scripts/check.mjs                        # 找出到底是哪个文件坏了
node scripts/sync.mjs                          # 闸门全绿后再抄进 profile
# 重启 DSH；若只是额度条/认号不显示，先看启动日志里的「认号表」那一行
node scripts/check.mjs --installed             # 复核两边一致
```

`check.mjs` 的乱码特征检查会误伤「正当使用某些生僻字」的文档，把路径写进 `scripts/mojibake-allow.txt` 即可对该文件放行（BOM 与 JSON 合法性不豁免）。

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
| `quotaEnabled` | `true` | 按实时额度（上游 `/v1/me`）选号；关掉退回纯无状态的优先级轮询 |
| `quotaStrategy` | `daily_first` | `daily_first` = 先看每日周期额度；`priority` = 只看临时、永久额度 |
| `quotaAutoPriorityByReset` | `false` | 按各号额度重置时间的先后自动编排选号顺序（不动你手填的顺序） |
| `quotaOverflowOnRpm` | `false` | 某个号的 28 RPM 窗口挤满时，在同一优先级层级里分流到还有额度的号 |
| `quotaCacheMs` | `60000` | 额度快照缓存时长（毫秒）：越短越准，每次刷新占一次上游请求 |
| `quotaAutoRefresh` | `true` | 后台按重置时间自动刷新额度（只在同一个网关挂多把 Key 时才会真的触发） |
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
| `panelEnabled` | `true` | 是否起本地账号面板（设置左栏的「智小航」页靠它取数，也可直接用浏览器打开） |
| `panelPort` | `41939` | 面板端口；被占用时自动顺延 |

`studentId` / `password` / `apiKey` 带 `role('secret')`，设置页按密钥字段渲染。

## 账号与额度面板

DSH 里打开 **设置 → 智小航**（左栏，和「WorkBuddy」「豆包」「插件市场」并排）就是一整页可编辑的账号管理：

- **账号**：增删账号、改昵称、换 API Key（Key 打码显示，改的时候才填）、改网关端口、单独启用/停用。剩最后一个账号时删除按钮禁用，不会把网关删空
- **提供商 id**：每个账号可以填一个 `providerId`（如 `zxh` / `cxy-zxh`），指向「设置 → 模型」里的那条 provider。对话框下沿的额度条靠它判断「现在用的是谁的号」；留空 = 这个号不显示额度条
- **模型**：勾选这个 provider 要暴露哪些模型 id（留空 = 上游报什么显示什么），也能手填上游新出的 id
- **保存**：一次 POST 提交，后端校验（端口 1024–65535 且不重复、每个号必须有 Key、空列表拒绝）后只重启改动过的账号 —— 只改昵称不会断连
- 每张账号卡片：在线状态、网关端口、当前 28 RPM 窗口已用/排队、累计请求与 429 重试、当前选路（直连/隧道）、隧道状态
- 额度：今日周期额度（已用 / 上限 + 进度条）、周期剩余、下次重置倒计时、永久额度（赠送 / 已用 / 余额）、可用合计（额度 + 永久）
- 读不到额度的账号会单独标红并给出原因（例如上游 401 / 网络不通），不影响其它账号

同一份数据也由插件内置的面板服务提供，浏览器直接打开即可（`panelPort` 被占用时会顺延，以启动日志里的地址为准；宿主没有同源路由时设置页会自动退回这个地址）：

```
http://127.0.0.1:41939/
```

面板只转发各账号网关的 `/health` 与 `/v1/me`，API Key 始终留在网关进程里；`/v1/me` 结果缓存 60 秒（每次查询会占该账号 28 RPM 窗口里的一个名额，所以不宜刷太快）。写接口只接受同源或本机请求，外站 Origin 一律 403。

### 只跑网关（不注册 provider）

如果你习惯在宿主设置里**自己配 provider 条目**指向本机网关（比如已有的 `zxh` / `cxy-zxh` 这类条目），把 `exposeProvider` 设为 `false`：插件仍然起网关、管隧道、做限速与脱敏，但**不在模型列表里注册自己那一组**，选择器里就只留你配的条目。

网关地址（端口以启动日志为准，被占用会自动顺延）：

```
http://127.0.0.1:41930/v1
```

⚠️ 本插件只带一个 Key（或 `apiKeys` 池），**不按每个请求的 `Authorization` 头选 Key** —— 多条 provider 条目指向同一个网关时会共用同一份 Key，宿主的 `apiKeyEnv` 在这种用法下不起作用。

### 多账号（让每个号都真的用上）

上游的限速**按 Key 计**，而网关**不采信请求头里的 `Authorization`** —— 它一律用自己配置里的那把 Key。所以在 PI 那套做法下（多条 provider 条目指向同一个网关、各自带不同的 Key），**实际只有一个号在工作，别的号在空转**（实测过：两条 provider 带的 Key 不同，但网关只发自己配置的那把，另一把从未被使用）。

要让两个号都真的用上，就得**一个号一个网关** —— 现在直接在 **设置 → 智小航** 里点「添加账号」、填昵称和别人的 Key 就行，不用手改 YAML（等价于下面这段配置）：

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

### 对话框里的额度条（用谁的号，显示谁的额度）

对话框下沿会多一条细额度条，只在**当前模型确实走南航的号**时出现：

```
● 我自己  ▓▓▓▓▓▓░░░░  12.50 / 20  剩 13.00  3/28 RPM  23:59 重置
```

- 归属默认**自动判定**：`设置 → 模型` 里哪条 provider 的 `baseURL` 指着本机回环端口（比如 `http://127.0.0.1:41930/v1`），当前模型走那条 provider 时，就用跑在 41930 的那个号 —— 你的号在 41930、室友的在 41931，切模型就自动换人，不用手填任何东西
- 想固定归属也可以手填账号上的「提供商 id」，手填优先于端口推断；「智小航」面板会把自动认出来的那条显示在输入框的占位文字里（例如 `自动识别：zxh`）
- **指向公网上游的 provider（DeepSeek 官方、Codex、豆包、WorkBuddy…）一律不渲染这条**，不会把南航的额度串到别的模型上
- 号换成室友的、端口改了、Key 换了，额度条自动跟着新网关走（每 10 秒刷新一次，和你切模型时立即更新）
- 额度查询本身会占用被查账号 28 RPM 窗口里的一个名额，面板按端口缓存 60 秒，不会刷爆

**新加模型到底该在哪加？** 两件事，别混：

| 想做的事 | 在哪做 |
| --- | --- |
| 让 DSH 多出一条「提供商」（名字、baseURL、Key、选模型下拉里那一组） | **设置 → 模型 → 添加模型提供商** |
| 管南航的号（谁的 Key、几个号、每个号暴露哪些模型 id、本机端口） | **设置 → 智小航** |

也就是说：新增一个**号**（比如室友的 Key）在「智小航」里加；新增一个**非南航的提供商**（比如另一家 API）在「设置 → 模型」里加。南航的号加完记得确认它的「本机端口」和 provider 的 `baseURL` 端口一致 —— 端口对上，额度条自己就挂上了，不用回填 id。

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

Node.js v24.21.0，真实上游、真实凭据，**46/46 通过**（当时网关层 v1.7.0；升到 v1.9.2 后的重跑结果见下面的 v0.10.0）：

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

### 修复记录：额度条一直不显示（v0.9.1 → v0.9.3）

**症状**：v0.9.0 装好后对话框下沿没有任何额度条，切到智小航的模型也不出现。

**原因**：v0.9.0 只按账号上**手填的** `providerId` 认号。真实环境里这两个号从来没填过 —— 用户的 `cordis.patch.yml` 里 `zxh` / `cxy-zxh` 两条 provider 分别指着 `http://127.0.0.1:41930/v1` 和 `:41931/v1`，账号上的 `providerId` 却是空串，于是「当前 provider 对不上任何号」→ 永远 `null` → 永远不渲染。

**修法**：认号有两级 —— 手填的 `providerId` 优先；没填就按「provider 的 `baseURL` 端口 == 账号的 `gatewayPort`」自动判定：

```
loader.entries() → name 匹配 dsh-llm-pi-ai 的那条 → fiber.effectiveConfig.providers
                 → 取 baseURL 的端口（只认 127.0.0.1 / localhost / ::1）
                 → { zxh: { port: 41930 }, 'cxy-zxh': { port: 41931 } }
```

`/api/status` 多带一份 `providers` 表，面板的配置里每个账号多出 `savedProviderId` / `detectedProviderId`，额度条用它按当前 provider 找号。读 loader 条目的方式照抄 `@deepseek-ai/dsh-web-deepseek-api` 的 `routeConfig()`（`ctx.get('llm')` + `ctx.get('loader')`，读 `fiber.effectiveConfig`），不是自己猜的结构。

顺带修了两处：自动识别出来的值**不写回** `accounts.json`（端口改了它自己会变，写死反而会错），以及 dock 注册补上 `inject: (sessionId) => …` 显式声明要 `sessionId`。

**v0.9.2 补修（真实运行时仍然空表）**：重启 DSH 后直接问运行中的插件，`/api/status` 里 `providers` 还是 `{}` —— 说明真实运行时读 loader 比文档里的写法更挑：

- 条目的 `id` 会被宿主前缀化（`plugin_manager` 里看到的就是 `include:llm-pi-ai`），只按包名筛会一个都筛不到；
- 严格取服务（`ctx.get('loader')`）在隔离作用域下会抛 `cannot get property "loader" without inject`，而原来的代码把异常吞掉变成了空表。

所以 v0.9.2 改成：**逐个姿势取 loader**（`ctx.get` → `ctx.reflect.get(name, false)` → `ctx.root.reflect.get(name, false)` → `ctx.loader` 属性）；**同时按 `id` 与 `name` 匹配 pi-ai**；**一个都匹配不到时退回全树扫描**（判据只剩「baseURL 是本机回环」，最终是否绑定某个号仍然要求端口相等，所以不会串号）；每步结果都写进 `/api/status` 的 `providerScan`：

```
curl http://127.0.0.1:<web端口>/plugins/dsh-zhixiaohang-connect/api/status
→ providerScan: { loaderAccess, loaderNotes, entries, mode, matched, providersSeen, routes }
```

**验证**：离线测试 23 条全过（v0.9.2 新增 1 条覆盖 id 前缀、宽松反射取法、全树扫描与诊断）。真实运行时要重启 DSH 才会加载新插件代码。

**v0.9.3 兜底（loader 彻底取不到也能用）**：不管上面哪种取法，只要运行时那条 `loader` 服务仍然拿不到，`providers` 就还是空表。v0.9.3 加最后一道兜底：直接读 profile 的 `cordis.patch.yml`（宿主写配置的地方，用户在「设置 → 模型」里改 baseURL 也落在这里），解析 `llm-pi-ai` 块里的 `providers:` 表 —— 认块式（`zxh:` 换行写字段）和流式（`zxh: { baseURL: ... }`）两种写法，只收回环 `baseURL`，跳过 provider 里的 `models:` 列表（那些也是 `- id:` 行），并取 `displayName`。取数顺序：loader 的 pi-ai 条目 → loader 全树扫描 → patch 文件；`/api/status` 的 `providerScan.mode` 会写成 `pi-ai` / `scan-all` / `patch-file`，一眼看出这次是走哪条路。

用真实 profile 的 `cordis.patch.yml` 验过：解析出 `zxh → 41930（阿乐智小航）`、`cxy-zxh → 41931（陈新言智小航）`。

**验证**：离线测试 23 条全过（v0.9.3 新增 1 条用真实文件形状的夹具覆盖块式、流式、models 列表干扰与 `findProviderRoutes` 兜底）。

### 常设防线（v0.9.4）

**症状**：插件「整页消失」—— 左侧栏那一页、设置里的「智小航」页、网关端口全都没了，日志只说装载失败。

**原因**：改版本号时用 PowerShell 管道重写了 `package.json`，中文变成乱码、还吃掉一个引号 → 非法 JSON → **宿主连包都解析不了**，自然什么都加载不出来。这不是配置问题，也不是操作顺序问题。

**v0.9.4 做的事**（把「一次修好」升级成「以后不会再犯」）：

- `scripts/check.mjs`：静态闸门。清单必须 `JSON.parse` 通过且 `main` / `exports` / `files` / `dsh.bundle.patch` 指向的文件都在；文本文件不得带 BOM、不得命中 GBK 乱码特征字（特征写成 `\u` 转义，必要时用 `scripts/mojibake-allow.txt` 放行）；所有 JS 过 `node --check`；`config.example.json` 必须可解析；`cordis.patch.yml` 必须有本插件条目。`--installed` 时再逐文件比对源码与安装副本的 sha256。
- `scripts/sync.mjs`：闸门全绿才同步，复制完逐文件 sha256 复核、并确认落地的 `package.json` 仍可解析；`npm run check` / `npm run sync` / `npm run check:installed` / `npm run verify` 四个入口。
- 启动诊断：启动日志新增一行「认号表（来源 …）」，写明每条回环 provider 指向哪个端口、每个账号最后绑到哪个 provider、哪些账号还没挂上，并提示补一条 `baseURL: http://127.0.0.1:<端口>/v1` 的提供商即可自动认号。认号表读不出来时只记一条 error，**不影响网关**。
- fail-soft：读宿主活对象（`fiber.effectiveConfig` 这类 getter / 隔离代理）任何一步抛错都只跳过那一条，最多在 `providerScan.rowErrors` 里留痕；profile 配置解析失败也只当作「没有兜底数据」，不让面板接口 500。
- 前端也不静默：额度条每次只有一处依赖宿主内部服务（`ctx.modelDirectories`）。整台宿主都没有这个服务时，浏览器控制台会**只打一次** `[智小航] 宿主没有 modelDirectories 服务：额度条无法判断当前 provider，先隐藏（可能是 DSH 内部接口变了）`；单个会话取不到（子 agent 没有模型选择器）仍按正常情况静默隐藏。
- 纪律写进文档：改源码只用编辑工具，别用 shell 管道重写文件（详见上面「稳定性与自检」）。

**验证**：`node scripts/check.mjs` 全绿（清单 1、入口 3、编码 24 个文本文件、语法 16 个 JS、数据文件 3 项）、`node scripts/check.mjs --installed` 逐文件一致；离线测试 25 条全过（v0.9.4 新增 2 条：宿主条目 getter 抛错时只跳过该条并留痕、profile 配置不成形时只当「没有兜底数据」）。

### 修复记录：DSH 0.3.0-rc.1 升级后整插件被跳过（v0.9.5）

**症状**：DSH 自动升级到 `0.3.0-rc.1` 并重启后，插件「整层消失」——41930/41931/41939 三个端口都没监听，界面报

```
503 "acp-proxy failure: connect-refused 127.0.0.1:41931 (circuit open, next probe +58s)"
```

而且 `gateway.log` 在重启后**一行启动日志都没有**，`%APPDATA%\dsh-zhixiaohang-connect\` 里的账号、配置都还在。

**原因**：`@deepseek-ai/dsh-app-boot` 的 `loadProfileDirectory()` 在组合 profile 前会对每个 bundle 调 `evaluatePluginCompatibility(manifest)`：

```js
const issue = evaluatePluginCompatibility(bundleManifest, exemptions);
if (issue !== void 0 && !issue.exempted) throw new Error(pluginCompatibilityWarning(issue));
// throw 被 catch 成 skippedBundles.push(...) → 该 bundle 的 patch 层整体不应用
```

判定规则（同文件注释）：**自带 `engines.dsh` 时只看它、忽略 peers；否则每个 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 都必须匹配**。我们原来只有 `peerDependencies: {"@deepseek-ai/dsh-llm": ">=0.2.2-rc.5 <0.3.0-0"}`，`0.3.0-rc.1` 落在区间外 → bundle 被跳过 → `cordis.patch.yml` 里那条 `- id: dsh-zhixiaohang-connect` 找不到目标、变成空操作，于是不加载、不打日志、不监听端口。

**踩坑细节**：`semver` 默认把预发布版排除在区间外，`<0.4.0-0` 这种「只放宽上界」的写法**依旧不匹配** `0.3.0-rc.1`（实测 `satisfies('0.3.0-rc.1', '>=0.2.2-rc.5 <0.4.0-0') === false`）。必须让比较器里出现同一个 `major.minor.patch` 的预发布版本号：

```json
"engines": { "dsh": ">=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0" }
"peerDependencies": { "@deepseek-ai/dsh-llm": ">=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0" }
```

**v0.9.5 做的事**：`engines.dsh` 与 peer 范围同时放宽到覆盖 0.3.0 预发布；同步到 profile 后逐文件 sha256 一致；`satisfies('0.3.0-rc.1', 范围) === true`。

**顺带修的两处环境问题**（不是插件 bug，但会连带出问题）：

- 源码目录被挪到了 `D:\工作文件夹\zxh插件\dsh-zhixiaohang-connect`，profile 的 `package.json` 里 `"file:D:/工作文件夹/dsh-zhixiaohang-connect"` 已失效，已改成新路径——否则下次 `pnpm install` 会解析失败，插件照样装不回来。
- 插件被跳过时 Desktop **不落盘** stderr，所以看不到 `dsh: skipping profile bundle …` 这行。以后再遇到「整层消失」，判断顺序：端口没监听 → `gateway.log` 无启动行 → 对 `app.asar/package.json` 的 `version` 看 DSH 是不是刚升级过 → 查本文件顶部的 `engines.dsh`。

**以后升级 DSH 的规矩**：DSH 每次跨大版本（`0.3.x` → `0.4.x`）都会拿 `engines.dsh` 卡一次，升级后先 `node scripts/check.mjs --installed` 并重启确认端口在监听；如果又「整层消失」，按上面的顺序查，别先怀疑账号或 Key。

**验证**：静态闸门全绿、离线测试 25 条全过、安装副本 0.9.5 且 `engines.dsh` 对 `0.3.0-rc.1` 匹配为 true；重启 DSH 后 41930/41931 恢复监听、左侧栏与额度条回来。

宿主接口按 DeepSeek Harness `0.3.0-rc.1` 核对（同样兼容 `0.2.2-rc.5`），参照已发布的 `dsh-doubao-dock`。声明的 `@deepseek-ai/dsh-llm` peer 范围见 `package.json`，不等于已验证全部历史版本。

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

### 上游网关层升到 v1.9.2（v0.10.0）

**做了什么**：`vendor/gateway/*.js` 从上游 [sedirk/zxh-guard](https://github.com/sedirk/zxh-guard) **v1.7.0** 整体升到 **v1.9.2**，新增 `vendor/gateway/quota.js`。带过来的上游能力：

| 上游版本 | 带过来的东西 |
| --- | --- |
| v1.8.0 | 实时额度快照 `GET /v1/me`、**每 Key 独立** 28 RPM 窗口、`quota.strategy`（`daily_first` / `priority`）、`overflowOnRpm` 同层分流、本地 `GET /quota` |
| v1.9.0 | `quota.autoPriorityByReset`：按各号额度重置时间自动编排选号顺序（不改手填顺序） |
| v1.9.1 | 隧道热生效不再误杀正在用的隧道；`TunnelManager.stop()` 竞态修复（`taskkill /T /F` 后等 11081 真的释放）；路由探测 singleflight；`/v1/me` 隧道自愈 |
| v1.9.2 | 撤掉 `deepseek/deepseek-v4.1-flash` 快捷预设；接口协议指引改为建议优先 Chat Completions（本插件本来就只走 `/v1/chat/completions`，无需改动） |

设置页相应新增 6 个开关（见上面 `配置 → 设置页` 表），把上游那套额度策略暴露出来，不用手改 `config.json`。

**为什么不会多打上游**：上游的额度后台刷新只在同一个网关挂**多把** Key（`activeKeys.length > 1`）时才触发；本插件是「一个账号一个网关、一把 Key」，所以默认配置下没有额外请求。额度仍只在面板看额度时按 60 秒缓存查一次 `/v1/me`。

**验证**（2026-12-16，Node v24.21.0，真实上游代码，非 mock）：

- `node scripts/check.mjs`：**7 项全绿**（清单/入口、编码、语法、宿主数据文件），version=0.10.0
- `node test/control.test.mjs`：**25/25 通过**（含新增的「quota 设置叠到网关配置」用例）
- 进程内网关冒烟（真实 `createGateway` + v1.9.2 代码）：`/health` 200（2441 字节）、`/quota` 200、`statusSnapshot().plugin === 'dsh-zhixiaohang-connect'`、`apiPool` 带 `autoPriorityByReset` / `overflowOnRpm` / `rpmOverflows`、`rateLimit.perKey` 每号独立 28 RPM、重启装载 0 警告
- 与上游 v1.9.2 逐字节复核：除 `gateway.js:1402` 的自报名外**全部一致**

**已知取舍**：设置页的 `quota*` 字段是**显式值**（和 `rpm`、`tunnel*` 同一套语义），会覆盖 `config.json` 里的 `quota` 段；想用 `config.json` 精细控制就先别在设置页碰这些项。`quota.strategy` 写错词（不是 `priority`）一律按 `daily_first` 处理。

## 限流与额度：它是什么、不是什么

**它不做的事**（这三件才是「绕过」）：

- 不改上游的配额，也不伪造任何身份头 —— 请求原样以该账号的 Key 发出
- 不用同一把 Key 多开并发去撞限流，429 只会退避重试，不会硬刷
- 不把几个号伪装成一个号，也不在你和上游之间偷偷加一层缓存来虚报额度

**它做的事**：把「28 RPM」这条**硬约束**变成**排队**。原来的客户端是一超限就报错，现在是超出的请求在本地排队等窗口滑动，跑满 28 次就等，等到有位置再发。

- 上游的限速**按 Key 计**，所以**一个号一个网关、一条独立的 28 RPM 窗口**：一个号跑满不会挤另一个号
- 两个号、两条窗口，总量上当然能到约 56 RPM —— 但那是**两个人各自的账号配额**，学校看到的是「每个号都在自己的限额内正常使用」，不是某个号被放大了
- 同一个号在多个宿主/客户端里同时用，仍然共享那 28 RPM —— 这是排队，不是变多

**「限速窗口」这一栏读法**（`admitted / limit` + `排队中`）：

| 字段 | 意思 |
| --- | --- |
| `admitted / limit`（如 `1 / 28 RPM`） | 最近 60 秒滑动窗口里已经放行了几次 / 上游给这个号的上限（默认 28） |
| `排队中` | 现在正卡在窗口上等位置的请求数；这里长期大于 0 说明你打得比 28 RPM 快，只是被排队消化了 |
| `累计请求` | 这个网关进程启动以来转发过多少次上游请求 |
| `429 重试` | 上游仍然回 429 的次数（正常应为 0；不为 0 多是因为窗口边界抖动，网关会冷却后重试） |

## 与上游网关的差异

为保证可审计，`vendor/gateway/*.js` 逐字节复制自 [sedirk/zxh-guard](https://github.com/sedirk/zxh-guard) **v1.9.2** 的 `lib/`，**唯一**一处改动是 `/health` 里的自报名，避免用户排障时看到别的插件名：

```diff
--- a/gateway.js  (v1.9.2)
+++ b/gateway.js
@@ -1402,1 +1402,1 @@
-      plugin: 'local.zhixiaohang-guard',
+      plugin: 'dsh-zhixiaohang-connect',
```

只带网关的依赖闭包，**不带 PI-Desktop 专用的文件**：

| 带上（10 个） | 不带 | 为什么 |
| --- | --- | --- |
| `config.js` `gateway.js` `net-isolate.js` `quota.js` `rate-limit.js` `responses-compat.js` `retry.js` `sanitize.js` `transport.js` `tunnel.js` | `engine.js` | PI 入口用的隧道引擎下载/校验，DSH 里由 `bin/install-zju-connect.ps1` 负责 |
| | `config-admin.js` + `renderer/config.html` | PI 配置面板（HTML/后端），DSH 里由插件设置页替代 |
| | `main.js` / `manifest.json` / `bin/*.ps1` / 托盘脚本 | PI 插件外壳与 Windows 托盘，DSH 不需要 |

`vendor/gateway/package.json` 只用于声明该目录为 CommonJS（根 `package.json` 是 `type: module`），不参与逻辑。全部 10 个文件都只用 Node 内置模块，零第三方运行时依赖。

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
