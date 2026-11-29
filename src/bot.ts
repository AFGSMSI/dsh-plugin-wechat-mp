/**
 * The official-account adapter shell: callback intake, token cache, the 客服消息 send path and error classification.
 *
 * Personal WeChat has no bot API. It reaches this adapter through a 公众号 (a 测试号 is enough for personal use):
 * the follower sends a text message, WeChat posts the XML envelope to the callback listener, and the agent answers
 * through `cgi-bin/message/custom/send`, which keeps the 48-hour service window every follower conversation has.
 *
 * Scope: text. Inbound media becomes a placeholder for the agent (voice uses its `Recognition` text, an image its
 * URL); outbound media is rejected, because it would need the temporary-media upload API.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-wechat/bot
 */

import { createServer, type Server } from 'node:http'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  Adapter, PlatformError, type InboundMessage, type PlatformErrorInit, type PrepareContext,
  type ResolvedResource, type ResourceKind, type ResourceRef, type SendContext, type SentPart, type Session, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
import { type Http } from '@deepseek-ai/cordis-plugin-http'
import { h, normalize } from '@deepseek-ai/satori-element'
import { Config, type WechatConfig } from './config.ts'
import { createTextMode, recipientOf, type WechatModes, type WechatTextPayload } from './mode.ts'
import { readXml, signatureOf } from './xml.ts'

/** `cgi-bin/token` answer. */
interface TokenAnswer {
  access_token?: string
  expires_in?: number
  errcode?: number
  errmsg?: string
}

/** `cgi-bin/message/custom/send` answer. */
interface SendAnswer {
  errcode?: number
  errmsg?: string
  msgid?: number
}

/** An access token with the moment it stops being used, kept a little short of its real expiry. */
interface CachedToken {
  value: string
  until: number
}

/** Attempts one outbound part gets when the network drops it; a lost request was never published. */
const SEND_ATTEMPTS = 3
/** Wait before the second and third attempt, in milliseconds. */
const RETRY_BACKOFF_MS = [400, 1200]

/**
 * Wait, but wake up early when the publication is cancelled.
 *
 * @param ms - Milliseconds to wait.
 * @param signal - Aborts the wait.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

/** Narrow an unknown JSON answer to an object without asserting a shape. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Build the request body of one text part, keeping only fields the API accepts.
 *
 * @param payload - Body the mode serialized.
 * @param fallback - `touser` used when the payload names none (the addressed chat).
 * @returns A body with `msgtype: 'text'` and the characters to send.
 */
function textPayloadOf(payload: unknown, fallback: string | undefined): WechatTextPayload {
  const body: WechatTextPayload = { msgtype: 'text', text: { content: '' } }
  if (isRecord(payload)) {
    if (typeof payload.touser === 'string' && payload.touser) body.touser = payload.touser
    const text = payload.text
    if (isRecord(text) && typeof text.content === 'string') body.text.content = text.content
  }
  const touser = body.touser ?? fallback
  if (touser) body.touser = touser
  return body
}

/**
 * One official account bound to the IM host.
 *
 * Bot id is `wechat:<appId>`; a chat is one follower, addressed as `user:<openid>`. The bot is online as soon as the
 * callback listener is bound — WeChat only ever calls in, so there is no session to open.
 */
export class WechatBot extends Adapter<WechatConfig, WechatModes> {
  /** Services this adapter needs: the host's `satori` (inherited from `Bot`) plus the shared `http` client. */
  static override inject: string[] = ['satori', 'http']

  /** The Schemastery schema, so the loader validates a YAML row before the adapter mounts. */
  static Config = Config

  private _modes: WechatModes | undefined
  private _server: Server | undefined
  private _token: CachedToken | undefined
  /** Outbound parts already sent per follower inside the current 48 h window. */
  private _sent = new Map<string, { used: number, since: number }>()

  /** The window the platform allows: one user message buys five 客服消息 for 48 hours. */
  private static readonly QUOTA_WINDOW_MS = 48 * 60 * 60 * 1000

  constructor(ctx: Context, config: WechatConfig) {
    super(ctx, config, { id: `wechat:${config.appId}`, platform: 'wechat' })
    this.selfId = config.appId
  }

  /** The `text` mode, built on first use. */
  override get modes(): WechatModes {
    return (this._modes ??= { text: createTextMode(this.config) })
  }

  override get modeOrder() {
    return ['text'] as const
  }

  /** Text only for now: media would need the temporary-media upload API. */
  override async upload(_ref: ResourceRef, _scope: string, _ctx: PrepareContext): Promise<ResolvedResource> {
    throw new PlatformError('limit', 'wechat: outbound media is not implemented', { code: 'no-media' })
  }

  /**
   * Append one JSON line to the optional trace file.
   *
   * A desktop host buffers its stderr and only writes it on a crash, so nothing the adapter logs is visible while
   * it runs. `logFile` is the one channel that answers "did my message arrive, and what did the API say".
   *
   * @param event - Fields of the line; `event` names the kind.
   */
  private trace(event: Record<string, unknown>): void {
    const file = this.config.logFile
    if (!file) return
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, `${new Date().toISOString()} ${JSON.stringify(event)}\n`)
    } catch {
 // Diagnostics must never break a message.
    }
  }

  override resourceScope(target: Target, _kind: ResourceKind): string {
    return target.chat.id
  }

  override classify(error: unknown): PlatformError {
    if (PlatformError.is(error)) return error
    const code = isRecord(error) && typeof error.code === 'number' ? error.code : undefined
    const message = isRecord(error) && typeof error.message === 'string' ? error.message : String(error)
    const init: PlatformErrorInit = { cause: error }
    if (code !== undefined) init.code = code
    return new PlatformError('retryable', message, init)
  }

  // ---------------------------------------------------------------------------------------------- outbound

  /**
   * Cached `access_token`, refreshed shortly before its two-hour expiry.
   *
   * @param signal - Aborts the token request of a cancelled publication.
   * @returns The token every `cgi-bin` call carries.
   */
  async accessToken(signal?: AbortSignal): Promise<string> {
    const now = Date.now()
    if (this._token && this._token.until > now) return this._token.value
    const query = new URLSearchParams({
      grant_type: 'client_credential', appid: this.config.appId, secret: this.config.appSecret,
    })
    const url = `${this.config.apiBase}/cgi-bin/token?${query.toString()}`
    const init: Http.RequestConfig = {}
    if (signal) init.signal = signal
    const response = await this.ctx.http(url, init)
    const answer = await response.json() as TokenAnswer
    if (!answer.access_token) {
      const init: PlatformErrorInit = { published: 'no' }
      if (answer.errcode !== undefined) init.code = answer.errcode
      throw new PlatformError('permission', `wechat: token refused (${answer.errcode ?? '?'} ${answer.errmsg ?? ''})`, init)
    }
    const lifetime = Math.max(60, (answer.expires_in ?? 7200) - 300) * 1000
    this._token = { value: answer.access_token, until: now + lifetime }
    this.trace({ event: 'token', expiresIn: answer.expires_in ?? 7200 })
    return answer.access_token
  }

  /**
   * Send one part, retrying a dropped request.
   *
   * The callback is acknowledged before the agent turn, so nothing replays a lost send for us: a `fetch failed`
   * that leaves the receipt `uncertain` is retried here, because the request never reached WeChat. A platform
   * refusal (44004, 45015 …) is final, except a stale token (40001/42001) — the cache is already dropped, so the
   * next attempt carries a fresh one.
   */
  override async sendPayload(payload: unknown, target: Target, ctx: SendContext): Promise<SentPart> {
    let last: unknown
    for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
      if (ctx.options.signal?.aborted) break
      if (attempt > 0) await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? RETRY_BACKOFF_MS.at(-1)!, ctx.options.signal)
      if (ctx.options.signal?.aborted) break
      try {
        return await this.sendOnce(payload, target, ctx)
      } catch (error) {
        last = error
        const stale = PlatformError.is(error) && (error.code === 40001 || error.code === 42001)
        if ((PlatformError.is(error) && !stale) || ctx.options.signal?.aborted) break
        this.trace({ event: 'retry', attempt: attempt + 1, error: String((error as Error)?.message ?? error) })
      }
    }
    if (last instanceof Error) throw last
    throw new PlatformError('retryable', 'wechat: send cancelled', { published: 'no' })
  }

  /** Give back the slot of a part the platform refused for a reason other than quota. */
  private refundQuota(touser: string | undefined): void {
    if (!touser) return
    const entry = this._sent.get(touser)
    if (entry && entry.used > 0) entry.used -= 1
  }  /**
   * Count one outbound part against the follower's window, refusing locally what the API would refuse with 45047.
   *
   * The platform rule is per user message: five 客服消息 in 48 hours. Counting here spares an API round-trip on a
   * quota that is already gone, and keeps a partial answer from burning the remaining budget on retries.
   */
  private consumeQuota(touser: string | undefined, maxParts: number): void {
    if (!touser) return
    const now = Date.now()
    let entry = this._sent.get(touser)
    if (!entry || now - entry.since > WechatBot.QUOTA_WINDOW_MS) {
      entry = { used: 0, since: now }
      this._sent.set(touser, entry)
    }
    if (entry.used >= maxParts) {
      this.trace({ event: 'quota-exhausted', touser, used: entry.used, maxParts })
      throw new PlatformError('permission', 'wechat: quota exhausted (5 per 48 h)', { code: 45047, published: 'no' })
    }
    entry.used += 1
  }


  /** One attempt: token, `cgi-bin/message/custom/send`, answer classification. */
  private async sendOnce(payload: unknown, target: Target, ctx: SendContext): Promise<SentPart> {
    const body = textPayloadOf(payload, recipientOf(target).touser)
    this.consumeQuota(body.touser, this.config.maxParts)
    const token = await this.accessToken(ctx.options.signal)
    const url = `${this.config.apiBase}/cgi-bin/message/custom/send?access_token=${encodeURIComponent(token)}`
    const init: Http.RequestConfig = { method: 'POST', data: body }
    if (ctx.options.signal) init.signal = ctx.options.signal
    const response = await this.ctx.http(url, init)
    const answer = await response.json() as SendAnswer
    if (answer.errcode) {
 // A refusal that is not about the quota (a malformed body, a stale token) should not eat a message slot.
      if (answer.errcode !== 45047) this.refundQuota(body.touser)
 // 40001/42001: the cached token is stale — drop it so the next part refreshes instead of failing the same way.
      if (answer.errcode === 40001 || answer.errcode === 42001) this._token = undefined
      this.trace({ event: 'refused', code: answer.errcode, errmsg: answer.errmsg ?? '', touser: body.touser,
        chars: body.text.content.length, bytes: Buffer.byteLength(body.text.content) })
      throw new PlatformError(answer.errcode === 45015 || answer.errcode === 45047 ? 'permission' : 'retryable',
        `wechat: send refused (${answer.errcode} ${answer.errmsg ?? ''})`, { code: answer.errcode, published: 'no' })
    }
    this.trace({ event: 'sent', touser: body.touser, chars: body.text.content.length,
      bytes: Buffer.byteLength(body.text.content), msgid: answer.msgid })
    return { id: String(answer.msgid ?? ''), kind: 'message', time: Date.now(), raw: answer }
  }

  // ----------------------------------------------------------------------------------------------- inbound

  /**
   * Turn one callback envelope into the session the IM host admits.
   *
   * @param xml - Envelope posted by WeChat.
   * @param now - Clock of the message id fallback; injected by tests.
   * @returns The session, or `undefined` when the envelope names no sender.
   */
  sessionOf(xml: string, now = Date.now()): Session | undefined {
    const from = readXml(xml, 'FromUserName')
    if (!from) return undefined
    const type = readXml(xml, 'MsgType') ?? 'unknown'
    const msgId = readXml(xml, 'MsgId') ?? `${from}:${now}`
    const created = Number(readXml(xml, 'CreateTime') ?? Math.floor(now / 1000)) * 1000
    const nodes = []
    if (type === 'text') nodes.push(h.text(readXml(xml, 'Content') ?? ''))
    else if (type === 'voice') nodes.push(h.text(readXml(xml, 'Recognition') || '[语音]'))
    else if (type === 'image') nodes.push(h.text(`[图片] ${readXml(xml, 'PicUrl') ?? ''}`))
    else if (type === 'event') nodes.push(h.text(`[事件] ${readXml(xml, 'Event') ?? ''}`))
    else nodes.push(h.text(`[${type}]`))
    const message: InboundMessage = {
      id: msgId,
      chat: { id: `user:${from}`, type: 'direct' },
      sender: { id: from },
      content: normalize(nodes),
      mentions: { self: true, all: false, users: [] },
      time: created,
      referrer: { msgId },
      raw: xml,
    }
    return this.session({ type: 'message', id: msgId, timestamp: created, message })
  }

  /** Admit one callback envelope; a redelivery of the same message is dropped by the intake dedupe key. */
  async accept(xml: string): Promise<void> {
    const session = this.sessionOf(xml)
    if (!session) return
 // Platform rule: every user message opens a fresh five-message budget for the next 48 hours.
    const openid = session.message?.chat.id.replace(/^user:/, '')
    if (openid) this._sent.set(openid, { used: 0, since: Date.now() })
    this.trace({ event: 'inbound', chat: session.message?.chat.id, type: readXml(xml, 'MsgType'), msgId: session.event.id })
    await this.receive(session)
  }

  // --------------------------------------------------------------------------------------------- lifecycle

  /**
   * The listener URL as bound, with the port the OS actually assigned (`port: 0` resolves here).
   *
   * @returns URL a 公众号后台 entry can point at (behind the tunnel that terminates TLS).
   */
  callbackUrl(): string | undefined {
    const address = this._server?.address()
    if (!address || typeof address === 'string') return undefined
    return `http://${this.config.host}:${address.port}${this.config.path}`
  }

  override async connect(): Promise<void> {
    const { host, port, path, token } = this.config
    if (!token) {
      this.ctx.logger.warn('wechat: Token 未配置，回调服务未启动（Token 是公众号后台“接口配置信息”里的那一串）')
      return
    }
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== path) {
        res.writeHead(404).end()
        return
      }
      const signature = url.searchParams.get('signature') ?? ''
      const timestamp = url.searchParams.get('timestamp') ?? ''
      const nonce = url.searchParams.get('nonce') ?? ''
      if (signatureOf(token, timestamp, nonce) !== signature) {
        res.writeHead(403).end('bad signature')
        return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(url.searchParams.get('echostr') ?? '')
        return
      }
      let body = ''
      req.on('data', (part: Buffer) => { body += part.toString() })
      req.on('end', () => {
 // WeChat waits 5 s and retries on a miss: acknowledge first, then hand the message to the agent. The hand-off goes
 // through setImmediate, so a cold session load (which blocks this thread for seconds) cannot delay the ack flush.
        res.writeHead(200, { 'content-type': 'text/plain' }).end('success')
        setImmediate(() => {
          void this.accept(body).catch(error => {
            this.trace({ event: 'inbound-error', error: String((error as Error)?.message ?? error) })
            this.ctx.logger.warn('wechat: inbound failed', error)
          })
        })
      })
    })
    this._server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve())
    })
    this.ctx.logger.info('wechat(%s): callback listening on %s', this.config.appId, this.callbackUrl())
    this.trace({ event: 'listen', url: this.callbackUrl(), appId: this.config.appId })
    this.online()
  }

  override async disconnect(): Promise<void> {
    const server = this._server
    this._server = undefined
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

export default WechatBot


