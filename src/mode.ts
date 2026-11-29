/**
 * The single `text` mode of the official-account adapter.
 *
 * A 客服消息 text body is the whole platform surface this adapter implements, so the mode renders every element
 * down to one string (`text` / `p` / `br` natively, everything else through the core fallback), splits it into
 * bodies the API accepts, and addresses each body to the follower of the target chat.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-wechat/mode
 */

import { defineMode, ElementRegistry, type Mode, type Prepared, type SerializeContext, type Target } from '@deepseek-ai/cordis-plugin-im-core'

/** Platform nodes, drafts and request bodies of this adapter. */
export interface WechatTypes {
  /** Rendered characters. */
  node: string
  /** One 客服消息 text, before resource resolution. */
  draft: string
  /** Exact `cgi-bin/message/custom/send` body. */
  payload: WechatTextPayload
}

/** One 客服消息 text body. */
export interface WechatTextPayload {
  /** Follower openid; always present on the wire. */
  touser?: string
  msgtype: 'text'
  text: { content: string }
}

/** Modes this adapter declares; `text` is the only one. */
export interface WechatModes {
  [mode: string]: Mode<any>
  text: Mode<WechatTypes>
}

/**
 * Split a long answer on line boundaries.
 *
 * WeChat rejects a text over its own limit with 45002/45003 rather than truncating, so the split happens here:
 * cut at the last newline that leaves at least half a window, otherwise cut exactly at the limit. The leading
 * newlines of the remainder are dropped so a chunk never starts with a blank line.
 *
 * @param text - Whole answer.
 * @param limit - Characters one 客服消息 may carry.
 * @returns One or more non-empty chunks in reading order.
 */
export function chunkText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit / 2) cut = limit
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) chunks.push(rest)
  return chunks
}

/**
 * The `touser` of one body, derived from the addressed chat (`user:<openid>`).
 *
 * @param target - Destination of the publication.
 * @returns A one-field object, empty when the chat id carries no openid.
 */
export function recipientOf(target: Target): { touser?: string } {
  const openid = target.chat.id.replace(/^user:/, '')
  return openid ? { touser: openid } : {}
}

/**
 * Build the `text` mode.
 *
 * @param config - Adapter configuration; only `textLimit` shapes the mode.
 * @returns The mode the bot declares as `modes.text`.
 */
export function createTextMode(config: Pick<WechatConfigLimit, 'textLimit'>): Mode<WechatTypes> {
  const elements = new ElementRegistry<WechatTypes>()
    .register('text', el => el.attrs.content ?? '')
    .register('p', (el, ctx) => `\n${ctx.render(el.children).join('')}`)
    .register('br', () => '\n')
  return defineMode<WechatTypes>()({
    id: 'text',
    elements,
    limits: { 'limit.text.chars': config.textLimit, 'limit.update.count': 0 },
 // `assemble` yields the drafts — plain text, one per chunk; `serialize` turns each draft into a request body.
    assemble: (nodes) => {
      const text = nodes.join('').replace(/\n{3,}/g, '\n\n').trim()
      return text ? chunkText(text, config.textLimit) : []
    },
 // `core.prepare()` hands `serialize` a `{ draft, resolved }` wrapper, so the characters are `msg.draft`;
 // writing the wrapper itself into `text.content` is what WeChat answers 44004 (empty content) to.
    serialize: (msg: Prepared<string>, ctx: SerializeContext) => ({
      ...recipientOf(ctx.target),
      msgtype: 'text' as const,
      text: { content: msg.draft },
    }),
  })
}

/** The slice of the adapter configuration the mode reads. */
interface WechatConfigLimit {
  /** Characters one 客服消息 text may carry. */
  textLimit: number
}
