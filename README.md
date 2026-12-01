# dsh-plugin-wechat-mp

一个给 **DeepSeek Harness** 用的**微信公众号（含测试号）** IM 适配器。你在自己的微信里给公众号发一句话，微信把它回调到本机，DSH 的 agent 处理完，再用**客服消息**接口把回答发回你的微信。

个人微信号没有官方接口，公众号是唯一合规路径。一个测试号就够用，不需要认证、不需要企业主体。

## 先说清楚：这是**自用 / 实验性**插件，不是能分发的产品功能

**不要指望装上就能用。** 它需要一台常开的电脑、一个公网回调地址、公众号后台的手工配置，还顶着微信客服消息的硬限制。把下面四条成本看完再决定要不要给「别人」用：

1. **公网入口得自己解决。** 微信只会往你给的 URL 回连，本机没有公网 IP 就必须开隧道。实测：cloudflared quick tunnel 重启就换域名（要回公众号后台重填），同一出口 IP 短时间反复建洞会被 **HTTP 429** 限流，隧道进程起来也未必解析；要稳定只能用 Cloudflare 命名隧道（需账号 + 自有域名）或自己的服务器。
2. **公众号后台要手工配。** 测试号或正式号 → 服务器配置填 URL、填 Token、消息加解密选明文 → 提交时微信发签名 GET 验一次。填错一个字就是「请求超时」，没有自助诊断。
3. **平台限制写得比文档还死。** 用户发一条消息，48 小时内最多下发 **5 条**（45047）、单条 **2048 字节**（45002）、窗口外主动推送直接 **45015**。约等于两天 2–5 轮问答，配额用完只能等对方再说话。
4. **宿主必须一直开着。** 关掉 DSH 就没有回调；刚启动的 30–40 秒里主线程被初始化占住，回调慢过微信的 5 秒重投窗口。

**如果你的目标是让普通用户零配置用上 DSH**，官方支持的通道是「凭证 + 出站长连接」：

- **飞书自建应用**：官方适配器 `@deepseek-ai/cordis-plugin-im-adapter-lark` 走 `wss://open.feishu.cn/callback/ws` 的 protobuf 长连接。飞书官方文档原话——*“无需提供公网 IP 或域名、无需使用内网穿透工具”*（[使用长连接接收回调](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/step-1-choose-a-subscription-mode/configure-callback-request-address?lang=zh-CN)）。
- **QQ 官方机器人**：官方适配器 `adapter-qq`，`GET /gateway` 拿地址后连 WebSocket 网关，同样只需要 appId/appSecret。

微信公众号**没有**长连接能力，只有 HTTP 回调推送，所以「零配置」这条路在微信上不存在——这不是适配器没写好，是平台差异。

结论：本插件适合**自己用**，或作为「DSH 的 IM 扩展点能被第三方接上」的参考实现；不适合分发给不想折腾网络和公众号后台的用户。


## 它做什么

```
你的微信 ──发消息──▶ 公众号 ──回调(签名 GET/POST)──▶ 本机 dsh-wechat（8765/8790 任意端口）
                                                        │
                                                        ▼
                                              IM host ──▶ agent（跑在你选的 cwd）
                                                        │
你的微信 ◀──客服消息 text── cgi-bin/message/custom/send ◀┘
```

- 一个会话 = 一个关注者，聊天 id 是 `user:<openid>`，bot id 是 `wechat:<appId>`。
- 只走文本：入站语音取它的 `Recognition` 文字，图片/事件变成占位符；出站不支持图片（要临时素材上传接口）。
- 长回答切成多条客服消息：单条 **2000 字节**（微信硬上限 2048，中文约 683 字），一条用户消息最多回 **5 条**（`maxParts`），超出的段会省略并在末条注明。
- 48 小时服务窗口：对方必须先说话，窗口外的主动推送会被微信拒绝（45015）。
- **这是公众号客服消息的天花板：用户每发一条消息，48 小时内最多下发 5 条。** 它不是聊天通道——约等于两天 2–5 轮问答，配额用尽只能等（45047）。适配器按这个口径本地记账：同一条用户消息的第 6 段直接不发，省掉一次注定失败的调用；对方再发消息则开启新的 5 条窗口。要高频对话得换通道（企业微信应用、自建 H5），不是改这个适配器能解决的。
  官方口径见 [客服消息下发条数](https://developers.weixin.qq.com/miniprogram/dev/framework/open-ability/customer-message/send.html)、[全局错误码 45047](https://developers.weixin.qq.com/doc/oplatform/developers/errCode/index.html)。

## 安装

需要 DSH `>= 0.2.3-alpha.3`（IM host 的 `Adapter` 契约从这个版本起稳定）。

从 npm（发布后）：

```bash
dsh plugin --profile desktop add dsh-plugin-wechat-mp
```

直接从 Git 装：

```bash
dsh plugin --profile desktop add github:AFGSMSI/dsh-plugin-wechat-mp
```

`--profile` 换成你实际用的 profile（桌面版默认 `desktop`）。装完在 **设置 → 插件** 里能看到它。

装完要确认两件事，缺一样都会「装上了但没反应」：

1. 包名出现在 profile 的 `package.json` → `dependencies` 里（`dsh plugin add` 会自动写；手工拷贝节点的请自己补）。
2. profile 的 `cordis.patch.yml` 里有一条 `name: dsh-plugin-wechat-mp` 的 `im-wechat` 条目（配置见下一节）。

loader 只认依赖清单里声明过的包：patch 里写了 `name`、但 `dependencies` 里没有，那个条目会**静默不激活**——日志里只是一行 `did not activate`，端口不会监听。

改完这两处要**重启宿主**（关掉 DSH 再打开），不要只靠热重载：实测热重载只换掉适配器这一层，`im` 宿主不会重新绑定 `satori/receive`，回调照常回 `success`，但消息被静默丢弃（没有会话、没有回复、也没有报错）。

刚启动的 **30–40 秒** 里宿主在初始化，主线程会被占住，这时回调要等几十秒才回 `success`，超过微信的 5 秒；微信会重投同一个 `MsgId`，适配器按 `MsgId` 去重，所以不会重复回，但第一条回复会明显变慢。等 `logFile` 里出现 `listen`、并且带签名的 `GET` 能在 1.5 秒内应答，再发第一条消息。

## 配置

在 profile 的 `cordis.patch.yml` 里插入 IM 栈和这个适配器（端口按你的空闲端口改，8787 常被别的应用占用）：

```yaml
- insert:
    - id: im-http
      name: '@deepseek-ai/cordis-plugin-http'
      isolate: http:im
    - id: im-core
      name: '@deepseek-ai/cordis-plugin-im-core'
      isolate: http:im
    - id: im
      name: '@deepseek-ai/dsh-im'
      isolate: http:im
      config:
        sources:
          - id: wechat
            bot: wechat:wx你的AppID
            # 只有列在这里的 openid 能指挥这台电脑，务必填上，否则任何扫到测试号的人都能用
            users:
              - o你的openid
            writable: true
        defaultDispatch:
          agentPreset: standard
          provider: deepseek-official
          model: deepseek-flash
          cwd: D:\path\to\a\workspace
    - id: im-wechat
      name: dsh-plugin-wechat-mp
      inject: [im]
      isolate: http:im
      config:
        appId: wx你的AppID
        appSecret: 你的AppSecret
        token: 你填在公众号后台的那个Token
        host: 127.0.0.1
        port: 8790
        path: /wechat/mp
```

三个凭据都在 **公众号后台 → 设置与开发 → 基本配置**：AppID、AppSecret，以及「服务器配置」里的 Token。

## 公众号后台

1. **设置与开发 → 基本配置 → 服务器配置**：URL 填公网可达的回调地址，例如 `https://<隧道域名>/wechat/mp`，Token 与配置里一致，消息加解密方式选**明文模式**。
2. 提交时微信会发一个签名 GET，适配器回 `echostr` 即通过。
3. 本机没有公网 IP 就用隧道（cloudflared / cpolar / frp）。cloudflared 的 quick tunnel 默认 QUIC 在国内多数网络不通，加 `--protocol http2`。
4. 测试号在「接口配置信息」里同样填 URL 和 Token，然后用自己的微信关注它。

## 安全

适配器本身不做鉴权以外的访问控制：**能发消息进来的人就能指挥这台机器的 agent**。所以 `im` 的 `sources.users` 白名单是必须项，不是可选项。想再收窄，可以在 `defaultDispatch` 上用 `restrict` 只放行需要的工具。

## 排障

| 现象 | 原因 |
| --- | --- |
| 后台提交 URL 报「请求超时」 | 隧道没起来，或 QUIC 被墙（换 `--protocol http2`），或路径不是 `/wechat/mp` |
| 隧道「起来了」但域名解析失败 | quick tunnel 的域名已被 Cloudflare 回收；日志里旧 URL 会被误当成新的，重启前先清空日志再抓 URL |
| 反复重建隧道后被拒 | 同一出口 IP 建洞过频，接口返回 **429 TooManyRequests**；等冷却或改用命名隧道 |
| 发消息没反应 | 看 DSH 日志里有没有 `wechat(<appId>): callback listening`；没有就是 Token 没配置、端口没监听 |
| 插件装好了、端口却不监听 | 包没写进 profile 的 `dependencies`，loader 静默跳过该条目（见「安装」末尾两条） |
| 昨天还好、今天端口不监听 | `dependencies` 里那条 `file:` 指向的目录被桌面产物重建清掉了；把插件放进 profile 自己的目录（如 `profiles/desktop/plugins/dsh-plugin-wechat-mp`）再指过去 |
| 回执偶尔 `uncertain`（`fetch ... failed`） | 出站请求被网络丢掉；本插件对网络失败重试 3 次（400/1200 ms 退避），平台明确拒绝不重试 |
| 报 44004 empty content | 出站报文里 `text.content` 是空串（老版本把 draft 包装对象直接塞进去了），本仓库已修 |
| 报 45002 content size out of limit | 单条文本按 **字节** 限 2048（中文约 683 字），不是按字数；本仓库默认 2000 字节分片 |
| 报 45047 out of response count limit | 用户每发一条消息只有 5 条额度（48 小时），用完只能等；适配器每 5 条后本地就不再请求 |
| 报 45015 | 超出 48 小时服务窗口，让对方再发一条消息（但见上条：窗口内总配额仍是 5 条） |
| 报 40001/42001 | access_token 失效，适配器会自动重取，持续报就检查 AppSecret 与 IP 白名单 |

## 开发

```bash
npm install
npm test        # vitest，离线：不碰网络，回调用本机回环
npm run typecheck
npm run build   # tsdown → lib/index.js + lib/index.d.ts
```

源码结构与官方 `vendor/im/adapter-qq` 对齐：`config.ts`（schema）、`xml.ts`（签名与 XML）、`mode.ts`（text 模式与分段）、`bot.ts`（回调、token、发送）。

## 许可

MIT。
