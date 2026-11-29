/**
 * Callback-envelope helpers of the official-account adapter: WeChat's signature rule and its flat XML bodies.
 *
 * WeChat posts a flat `<xml>` document (every field a CDATA or plain child) and signs the callback query with
 * `sha1(sorted(token, timestamp, nonce))`. Both are protocol facts, so they live outside the bot class and are
 * testable without a server.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-wechat/xml
 */

import { createHash } from 'node:crypto'

/**
 * Signature WeChat computes for a callback.
 *
 * @param token - Token configured in 公众号后台 → 设置与开发 → 基本配置 → 服务器配置.
 * @param timestamp - `timestamp` query parameter of the callback.
 * @param nonce - `nonce` query parameter of the callback.
 * @returns Lowercase hex sha1 of the three values sorted lexicographically and concatenated.
 */
export function signatureOf(token: string, timestamp: string, nonce: string): string {
  return createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest('hex')
}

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
export function readXml(xml: string, tag: string): string | undefined {
  const cdata = new RegExp(`<${tag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`).exec(xml)
  const cdataText = cdata?.[1]
  if (cdataText !== undefined) return cdataText
  const plain = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)
  const plainText = plain?.[1]
  return plainText === undefined ? undefined : plainText.trim()
}
