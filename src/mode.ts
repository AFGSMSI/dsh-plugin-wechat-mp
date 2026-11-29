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
export function chunkText(text: string, limit: number, byteLimit = Number.POSITIVE_INFINITY): string[] {
  const fits = (chunk: string) => chunk.length <= limit && Buffer.byteLength(chunk) <= byteLimit
  if (fits(text)) return [text]
 // Pieces first: every line that fits stands alone, every line that does not is cut on character boundaries.
  const pieces: string[] = []
  for (const line of text.split('\n')) {
    if (fits(line)) {
      pieces.push(line)
      continue
    }
    let buf = ''
    for (const char of line) {
      if (buf && !fits(buf + char)) {
        pieces.push(buf)
        buf = ''
      }
      buf += char
    }
    if (buf) pieces.push(buf)
  }
 // Then pack neighbouring pieces back together, so an answer that barely misses still yields one extra chunk.
  const chunks: string[] = []
  let cur = ''
  for (const piece of pieces) {
    const candidate = cur ? `${cur}\n${piece}` : piece
    if (cur && !fits(candidate)) {
      chunks.push(cur)
      cur = piece
    } else {
      cur = candidate
    }
  }
  if (cur) chunks.push(cur)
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

/** Cut a string at a UTF-8 byte budget, never inside a character. */
function cutToBytes(text: string, limit: number): string {
  let out = ''
  let bytes = 0
  for (const char of text) {
    const size = Buffer.byteLength(char)
    if (bytes + size > limit) break
    out += char
    bytes += size
  }
  return out
}

/**
 * Build the `text` mode.
 *
 * @param config - Adapter configuration; `textLimit`/`textBytes`/`maxParts` shape the mode.
 * @returns The mode the bot declares as `modes.text`.
 */
export function createTextMode(config: Pick<WechatConfigLimit, 'textLimit' | 'textBytes' | 'maxParts'>): Mode<WechatTypes> {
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
      if (!text) return []
      const parts = chunkText(text, config.textLimit, config.textBytes)
 // One user message buys five outbound 客服消息 per 48 h (else 45047); keep the last one inside the budget anyway.
      if (parts.length <= config.maxParts) return parts
      const note = `\n（这条回复过长，后面 ${parts.length - config.maxParts} 段已省略）`
      const head = parts.slice(0, config.maxParts - 1)
      const tail = cutToBytes(parts.slice(config.maxParts - 1).join('\n'),
        Math.max(0, config.textBytes - Buffer.byteLength(note)))
      return [...head, `${tail}${note}`]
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
  /** UTF-8 bytes one 客服消息 text may carry; the API caps at 2048. */
  textBytes: number
  /** Outbound messages one user message buys; the API refuses the sixth with 45047. */
  maxParts: number
}
