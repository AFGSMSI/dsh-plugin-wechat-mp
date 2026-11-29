import { Adapter, Mode, PlatformError, PrepareContext, ResolvedResource, ResourceKind, ResourceRef, SendContext, SentPart, Session, Target } from "@deepseek-ai/cordis-plugin-im-core";
import z from "@deepseek-ai/schemastery";
import { Context } from "@deepseek-ai/cordis";
/** Production API host; a 测试号 uses the same domain. */
declare const DEFAULT_API_BASE = "https://api.weixin.qq.com";
/** Path the 公众号后台 has to be given; the tunnel in front of the adapter preserves it. */
declare const DEFAULT_CALLBACK_PATH = "/wechat/mp";
/** Default callback port; 8787 is the repository convention for an adapter's local listener. */
declare const DEFAULT_CALLBACK_PORT = 8787;
/** Adapter configuration. */
interface WechatConfig {
  /** 公众号 AppID; also the `wechat:<appId>` bot id. */
  appId: string;
  /** 公众号 AppSecret, used only for `cgi-bin/token`. */
  appSecret: string;
  /** Token of the 服务器配置; the callback signature is checked against it. */
  token: string;
  /** Address the callback listener binds to. */
  host: string;
  /** Port the callback listener binds to. */
  port: number;
  /** Path of the callback listener. */
  path: string;
  /** API base URL. */
  apiBase: string;
  /** Characters one 客服消息 text may carry; longer answers are split on line boundaries. */
  textLimit: number;
  /** UTF-8 bytes one 客服消息 text may carry; the API rejects anything over 2048 (measured: 2048 ok, 2108 → 45002). */
  textBytes: number;
  /** Outbound messages one user message buys; the API refuses the sixth with 45047 (5 per 48 h). */
  maxParts: number;
  /** Optional JSON-lines trace file; empty disables it. The host's own logger is not readable on a desktop run. */
  logFile: string;
}
declare const Config: z<WechatConfig>;
/** Platform nodes, drafts and request bodies of this adapter. */
interface WechatTypes {
  /** Rendered characters. */
  node: string;
  /** One 客服消息 text, before resource resolution. */
  draft: string;
  /** Exact `cgi-bin/message/custom/send` body. */
  payload: WechatTextPayload;
}
/** One 客服消息 text body. */
interface WechatTextPayload {
  /** Follower openid; always present on the wire. */
  touser?: string;
  msgtype: 'text';
  text: {
    content: string;
  };
}
/** Modes this adapter declares; `text` is the only one. */
interface WechatModes {
  [mode: string]: Mode<any>;
  text: Mode<WechatTypes>;
}
/**
 * Split a long answer into bodies the API accepts.
 *
 * WeChat rejects a text over its own limit with 45002 rather than truncating, and that limit is **bytes**, not
 * characters: the 客服消息 text caps at 2048 UTF-8 bytes, so 683 汉字 already fill it. Two budgets therefore apply —
 * the character window from the config and the byte window measured against the API (1900 by default, leaving slack).
 * Cuts prefer line boundaries; a line longer than the budget is cut between characters, never inside one.
 *
 * @param text - Whole answer.
 * @param limit - Characters one 客服消息 may carry.
 * @param byteLimit - UTF-8 bytes one 客服消息 may carry.
 * @returns One or more non-empty chunks in reading order.
 */
declare function chunkText(text: string, limit: number, byteLimit?: number): string[];
/**
 * The `touser` of one body, derived from the addressed chat (`user:<openid>`).
 *
 * @param target - Destination of the publication.
 * @returns A one-field object, empty when the chat id carries no openid.
 */
declare function recipientOf(target: Target): {
  touser?: string;
};
/**
 * Build the `text` mode.
 *
 * @param config - Adapter configuration; `textLimit`/`textBytes`/`maxParts` shape the mode.
 * @returns The mode the bot declares as `modes.text`.
 */
declare function createTextMode(config: Pick<WechatConfigLimit, 'textLimit' | 'textBytes' | 'maxParts'>): Mode<WechatTypes>;
/** The slice of the adapter configuration the mode reads. */
interface WechatConfigLimit {
  /** Characters one 客服消息 text may carry. */
  textLimit: number;
  /** UTF-8 bytes one 客服消息 text may carry; the API caps at 2048. */
  textBytes: number;
  /** Outbound messages one user message buys; the API refuses the sixth with 45047. */
  maxParts: number;
}
/**
 * One official account bound to the IM host.
 *
 * Bot id is `wechat:<appId>`; a chat is one follower, addressed as `user:<openid>`. The bot is online as soon as the
 * callback listener is bound — WeChat only ever calls in, so there is no session to open.
 */
declare class WechatBot extends Adapter<WechatConfig, WechatModes> {
  /** Services this adapter needs: the host's `satori` (inherited from `Bot`) plus the shared `http` client. */
  static inject: string[];
  /** The Schemastery schema, so the loader validates a YAML row before the adapter mounts. */
  static Config: import("@deepseek-ai/schemastery").default<WechatConfig>;
  private _modes;
  private _server;
  private _token;
  /** Outbound parts already sent per follower inside the current 48 h window. */
  private _sent;
  /** The window the platform allows: one user message buys five 客服消息 for 48 hours. */
  private static readonly QUOTA_WINDOW_MS;
  constructor(ctx: Context, config: WechatConfig);
  /** The `text` mode, built on first use. */
  get modes(): WechatModes;
  get modeOrder(): readonly ["text"];
  /** Text only for now: media would need the temporary-media upload API. */
  upload(_ref: ResourceRef, _scope: string, _ctx: PrepareContext): Promise<ResolvedResource>;
  /**
   * Append one JSON line to the optional trace file.
   *
   * A desktop host buffers its stderr and only writes it on a crash, so nothing the adapter logs is visible while
   * it runs. `logFile` is the one channel that answers "did my message arrive, and what did the API say".
   *
   * @param event - Fields of the line; `event` names the kind.
   */
  private trace;
  resourceScope(target: Target, _kind: ResourceKind): string;
  classify(error: unknown): PlatformError;
  /**
   * Cached `access_token`, refreshed shortly before its two-hour expiry.
   *
   * @param signal - Aborts the token request of a cancelled publication.
   * @returns The token every `cgi-bin` call carries.
   */
  accessToken(signal?: AbortSignal): Promise<string>;
  /**
   * Send one part, retrying a dropped request.
   *
   * The callback is acknowledged before the agent turn, so nothing replays a lost send for us: a `fetch failed`
   * that leaves the receipt `uncertain` is retried here, because the request never reached WeChat. A platform
   * refusal (44004, 45015 …) is final, except a stale token (40001/42001) — the cache is already dropped, so the
   * next attempt carries a fresh one.
   */
  sendPayload(payload: unknown, target: Target, ctx: SendContext): Promise<SentPart>;
  /** Give back the slot of a part the platform refused for a reason other than quota. */
  private refundQuota; /**
   * Count one outbound part against the follower's window, refusing locally what the API would refuse with 45047.
   *
   * The platform rule is per user message: five 客服消息 in 48 hours. Counting here spares an API round-trip on a
   * quota that is already gone, and keeps a partial answer from burning the remaining budget on retries.
   */
  private consumeQuota;
  /** One attempt: token, `cgi-bin/message/custom/send`, answer classification. */
  private sendOnce;
  /**
   * Turn one callback envelope into the session the IM host admits.
   *
   * @param xml - Envelope posted by WeChat.
   * @param now - Clock of the message id fallback; injected by tests.
   * @returns The session, or `undefined` when the envelope names no sender.
   */
  sessionOf(xml: string, now?: number): Session | undefined;
  /** Admit one callback envelope; a redelivery of the same message is dropped by the intake dedupe key. */
  accept(xml: string): Promise<void>;
  /**
   * The listener URL as bound, with the port the OS actually assigned (`port: 0` resolves here).
   *
   * @returns URL a 公众号后台 entry can point at (behind the tunnel that terminates TLS).
   */
  callbackUrl(): string | undefined;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
}
/**
 * Callback-envelope helpers of the official-account adapter: WeChat's signature rule and its flat XML bodies.
 *
 * WeChat posts a flat `<xml>` document (every field a CDATA or plain child) and signs the callback query with
 * `sha1(sorted(token, timestamp, nonce))`. Both are protocol facts, so they live outside the bot class and are
 * testable without a server.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-wechat/xml
 */
/**
 * Signature WeChat computes for a callback.
 *
 * @param token - Token configured in 公众号后台 → 设置与开发 → 基本配置 → 服务器配置.
 * @param timestamp - `timestamp` query parameter of the callback.
 * @param nonce - `nonce` query parameter of the callback.
 * @returns Lowercase hex sha1 of the three values sorted lexicographically and concatenated.
 */
declare function signatureOf(token: string, timestamp: string, nonce: string): string;
/**
 * Read one element out of the callback XML.
 *
 * WeChat wraps free text in `<![CDATA[…]]>` and leaves numbers and enumerations plain, so both shapes are read;
 * the CDATA form is tried first because a plain body never contains it.
 *
 * @param xml - Callback envelope.
 * @param tag - Element name, e.g. `FromUserName`.
 * @returns The element's text, or `undefined` when the envelope does not carry it.
 */
declare function readXml(xml: string, tag: string): string | undefined;
export { Config, DEFAULT_API_BASE, DEFAULT_CALLBACK_PATH, DEFAULT_CALLBACK_PORT, WechatBot, WechatBot as default, WechatConfig, WechatModes, WechatTextPayload, WechatTypes, chunkText, createTextMode, readXml, recipientOf, signatureOf };
//# sourceMappingURL=index.d.ts.map