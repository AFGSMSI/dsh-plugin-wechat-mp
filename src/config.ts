/**
 * Configuration of the official-account adapter.
 *
 * A 公众号 (a 测试号 is enough for personal use) reaches this adapter in one direction only: WeChat posts a follower's
 * message to `callbackUrl`, and the answer leaves through the 客服消息 API. `appSecret` and `token` are platform
 * secrets, so both are marked with the `secret` role and masked by the settings UI.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-wechat/config
 */

import z from '@deepseek-ai/schemastery'

/** Production API host; a 测试号 uses the same domain. */
export const DEFAULT_API_BASE = 'https://api.weixin.qq.com'

/** Path the 公众号后台 has to be given; the tunnel in front of the adapter preserves it. */
export const DEFAULT_CALLBACK_PATH = '/wechat/mp'

/** Default callback port; 8787 is the repository convention for an adapter's local listener. */
export const DEFAULT_CALLBACK_PORT = 8787

/** Adapter configuration. */
export interface WechatConfig {
 /** 公众号 AppID; also the `wechat:<appId>` bot id. */
  appId: string
 /** 公众号 AppSecret, used only for `cgi-bin/token`. */
  appSecret: string
 /** Token of the 服务器配置; the callback signature is checked against it. */
  token: string
 /** Address the callback listener binds to. */
  host: string
 /** Port the callback listener binds to. */
  port: number
 /** Path of the callback listener. */
  path: string
 /** API base URL. */
  apiBase: string
 /** Characters one 客服消息 text may carry; longer answers are split on line boundaries. */
  textLimit: number
 /** UTF-8 bytes one 客服消息 text may carry; the API rejects anything over 2048 (measured: 2048 ok, 2108 → 45002). */
  textBytes: number
 /** Outbound messages one user message buys; the API refuses the sixth with 45047 (5 per 48 h). */
  maxParts: number
 /** Optional JSON-lines trace file; empty disables it. The host's own logger is not readable on a desktop run. */
  logFile: string
}

export const Config: z<WechatConfig> = z.object({
  appId: z.string().required().description('公众号 AppID（测试号在“接口配置信息”上方）。'),
  appSecret: z.string().role('secret').required().description('公众号 AppSecret。'),
  token: z.string().role('secret').default('').description('服务器配置里的 Token，用于校验微信回调签名。'),
  host: z.string().default('127.0.0.1').description('回调服务监听地址；对公网暴露请走隧道。'),
  port: z.natural().default(DEFAULT_CALLBACK_PORT).description('回调服务监听端口。'),
  path: z.string().default(DEFAULT_CALLBACK_PATH).description('回调路径，需与公众号后台填写的 URL 路径一致。'),
  apiBase: z.string().role('url').default(DEFAULT_API_BASE).description('微信 API 基地址，测试号同样走这个域名。'),
  textLimit: z.natural().default(1800).description('单条客服消息的最大字符数，超出会被拆成多条。'),
  textBytes: z.natural().default(2000).description('单条客服消息的最大字节数（UTF-8）；微信硬上限 2048，中文一字约 3 字节。'),
  maxParts: z.natural().default(5).description('一条用户消息最多回几条；微信限 5 条/48 小时，第 6 条返回 45047。'),
  logFile: z.string().default('').description('可选：上报与发送的 JSON Lines 追踪文件路径（桌面版读不到宿主日志时用）。'),
}).description('微信公众号适配器设置')
