# magpie-freepi

> [English](README.md) · 简体中文

把 [free-pi](https://freepi.ai)（`api.freepi.ai`，看广告换免费模型的聚合网关）接入 [magpie](https://usemagpie.ai) 的供应商插件。直连上游，无需任何本地代理或额外进程。

非官方插件，通过逆向 free-pi-cli 的协议实现（结构同 [FreePi2API](https://github.com/ErfanBagheri404/FreePi2API)）。

## 特性

- **直连上游**：登录凭据保存在 magpie 的 `plugin-auth.json`（权限 600），请求自动走 magpie 为该供应商设置的代理（可在选项中切直连）。
- **两种登录方式**：GitHub 设备码登录（应用内点登录 → 浏览器输入代码），以及**浏览器登录**——打开 FreePI 的 Connect 页面，用 GitHub / Google / 邮箱登录后点 Connect（流程移植自 [lizimu0/magpie-freepi](https://github.com/lizimu0/magpie-freepi)，MIT）。两者写入同一份凭据形态，可共存。
- **动态模型目录**：实时拉取上游目录（当前 26 个可用模型），自动标注免费模型与倍率；上游不可达时回退内置静态表。
- **能力标注**：按模型标注推理与图片输入支持（来自上游规格、实测校对）；支持推理控制的模型提供 低/中/高 推理强度选择。
- **真实每日额度**：额度页显示 free-pi 的每日 credits 额度与 UTC 零点重置时间，路由可据此权衡账号。
- **广告自动上报**：free-pi 要求客户端展示广告才放行 completion；插件在每次请求前自动取一条横幅广告并上报曝光（不点击、不阻塞、失败不影响请求），上报计数可在账号卡片查看。

## 安装

```sh
magpie plugin add magpie-freepi-auth              # 从 npm
magpie plugin add github:aqiu817/magpie-freepi    # 或从 GitHub，或本地文件夹路径
magpie plugin login freepi                        # 浏览器完成 GitHub 设备码授权
magpie provider test freepi
```

应用内：插件 → 添加插件 → 填入包名/仓库/路径 → 在 freepi 行登录。

## 登录方式

`freepi` 供应商提供两种登录方式，在同一个登录入口里选择：

| 方式 | 怎么触发 | 用户要做什么 |
|---|---|---|
| **GitHub 设备码登录** | `magpie plugin login freepi`，或 freepi 行的登录按钮，选这个方式 | 浏览器打开 GitHub 设备授权页（代码已预填），授权即可 |
| **浏览器登录** | 同一个登录入口，选「浏览器登录」 | Magpie 打开 FreePI 的 `https://freepi.ai/connect?...` 页面（核对提示里的确认代码），用 GitHub、Google 或邮箱登录并点 **Connect**。插件轮询 connect 会话直到完成或过期（约 30 分钟）；不用复制粘贴，不需要本地回调端口，也不引入额外依赖 |

两种方式最终拿到的是同一个 FreePI JWT、同一个 `accountId`（`/me` 的 handle），并按同样的规则派生每账号 `x-session-id`，所以路由/sticky 行为完全一致。凭据只由 magpie 保存在它自己的 `plugin-auth.json`（权限 600）里，本插件不另存、也不打印明文；用任一方式重新登录会替换该供应商已存的凭据。

## 模型

以 magpie 模型选择器实时列表为准。**每个模型都按自己的倍率消耗每日额度**——此前的免费不限量活动已结束。上游目录自带倍率标注，插件会转换显示：

- `deepseek-v4-flash` / `particle`（~1x）是日常最省的选择，`glm-5.3-flash` ~1.5x、`solar-pro-4` ~0.6x
- 高端模型 2–60x（`claude-haiku-5.5` 2x、`deepseek-v4-pro` 18x、uncensored/abliterated 微调 20–60x），`deepseek-v4.1-flash-1017-ultrafast` 高达 ~295x——选择前留意倍率
- 偶尔仍会有免费活动（🔥 Free Unlimited）出现；活动期间插件会自动把相应模型标为 free

剩余每日额度（额度值由上游定，实测 2026-11-28 为 4,000 credits/日、UTC 零点重置）显示在账号卡片和 `magpie quota` 里。

上下文/输出上限来自 [models.dev](https://models.dev)（按上游 `stats_id` 反查）：多数模型 1M 级上下文；未收录模型按 128k/16k 保守标注。上游可能另有每请求限制。

## 选项

在 插件 → 已安装 → freepi 的选项里以 JSON 设置（或 `magpie plugin options freepi '{"direct":true}'`）：

| 选项 | 默认 | 说明 |
|---|---|---|
| `direct` | `false` | `true` 时绕过 magpie 代理链直连上游 |
| `adCount` | `true` | 在账号卡片以 aside 窗口显示本次运行已上报的广告曝光数（不参与路由） |
| `stripBanner` | `true` | 剥掉上游塞进补全内容的「Using free-pi from another tool?」推广段（以 U+2063/U+2060 不可见字符包裹）；官方 CLI 会把它渲染成广告条，中继不剥就会混进回答。**只剥展示层**：回传上游的 assistant 历史会以原始标记把该段原样包回去，会话内容对上游保持逐字节忠实 |

## 固定账号会话（Sticky account session）

free-pi 用 **(account sub, `x-session-id`)** 这一对作为会话身份。旧版插件整个安装只算一个 `x-session-id`、所有账号共用，一旦配置了多个账号，上游就会看到同一个 session id 出现在两个账号下，报 *“This conversation belongs to another Freepi account. Sharing or rotating accounts isn't allowed; use one account per person.”*。

修复分两部分（思路同 [freepi-bridge](https://github.com/ftuizi/freepi-bridge)）：

1. **按账号派生 `x-session-id`**：`sessionIDForAccount(accountId, host)` 用 `sha256("magpie-freepi-sticky|<hostname>|<accountId>")` 取前 16 字节拼成 UUID v4 形状——同一账号重启后仍一致、不同账号必然不同；用自己的前缀，不会和 bridge 对同一账号算出的 id 撞车。`accountId` 在登录时从 `/me` 取到并由 magpie 存进凭据记录。账号 id 尚未知时（OAuth 回调里的 `/me` 调用）或旧式 key 账号，则从 token 派生稳定 id；`~/.magpie-freepi/session-id` 的每安装 id 只保留给匿名 device-flow 阶段。
2. **会话固定到账号（sticky conversation → account）**：插件**不能决定 magpie 用哪个账号**——它只拿到 magpie 给它的那份 auth。真正的 sticky 是路由层的职责：在 magpie 里给该供应商配一个带 `stays=session` 的路由组（`cap` 组已经是 `order/stays session`），一个会话就始终落在一个账号上。插件负责把它**变得可观测**：维护一张 30 分钟过期（上限 4096 条）的 `会话 key → 账号` 表（key 优先取入站 `x-session-id` 请求头，否则取前 3 条消息 role+content 的 sha256）。同一个会话被轮到另一个账号时，写一条 warn 日志，并在响应头加 `x-freepi-sticky-warning: 1`（不阻断请求、不改响应体）。

**边界**：目的是让一个会话固定用一个账号，符合上游“one account per conversation”的预期；不做伪造身份、不用于绕过风控/封号检测、也不做账号池轮换规避——如果你的诉求是“绕开检测继续轮换账号”，本插件不提供这种能力。

### 串号回答转成错误

free-pi 在「对话属于另一个账号」时会返回 **HTTP 200 + 纯文本**（*This conversation belongs to another Freepi account…*）。宿主会把它当模型回答，直接结束本轮。插件只把这一个回答改写成 **HTTP 500**，body 为 `{"error":{"code":"conversation_account_mismatch"}}`，并带 `x-freepi-account-mismatch: 1` 响应头，让 magpie/Hermes 能换号重试或 failover，而不是停住。其他 200 响应原样通过。

**为什么用 500 而不是 409**：magpie 的 `retryable()` 集合是 `401,402,403,404,408,429,451` 和 `>=500`，**409 不在其中**。所以 409 会被原样交回客户端——magpie 既不会试该 provider 的下一个账号，也不会换组内下一个渠道，这一轮就停在那里。5xx 则进入正常的 failover 路径，请求会换账号或换渠道继续。代价是应答的那个账号会被短暂冷却（500 被归为普通失败）；这可以接受：这段会话本来就绑在那个账号上，它没法服务这段会话。可以用 `x-freepi-account-mismatch: 1` 响应头（或 `conversation_account_mismatch` 错误码）把它和真正的上游 5xx 区分开。

## 免责声明

- **非官方**：本插件与 free-pi 无关；协议逆向自 free-pi-cli，`consent`、版本门槛、广告接口随时可能变更导致失效。
- **广告机制**：free-pi 以广告收入支付推理成本，插件仿照 headless 代理的通行做法自动上报横幅曝光（仅曝光、不点击）。请知悉并自行判断是否符合你的使用意愿；如希望以真实浏览支持服务方，请使用官方 CLI。
- **数据提示**：上游目录标注 `muse-spark-1.3-contributor` 会用你的数据训练（free-pi + Meta）；登录时上游亦要求同意「会话可能用于训练模型」条款。介意者请避开相关模型或自行斟酌。
- **额度消耗**：倍率模型按上游规则消耗每日 credits，用完进入慢车道或等待。
- 仅供个人使用，请勿用于绕过付费服务的生产场景。

## 开发

```sh
node --test
```

```
index.mjs            # 入口：FreePiPlugin（唯一插件导出）+ _internal
lib/upstream.mjs     # 上游契约：常量/版本自校准/头/device flow/广告门
lib/sticky.mjs       # 可观测的 会话→账号 表 + 会话 key
lib/catalog.mjs      # 静态模型表 + 目录解析 + models.dev limits
test/                # node:test，mock fetch，不打真网
```

## License

Apache-2.0
