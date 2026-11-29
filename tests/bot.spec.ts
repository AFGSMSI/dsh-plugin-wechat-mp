/** The adapter shell: identity, lifecycle, callback verification and envelope decoding. */
import { describe, expect, it, vi } from 'vitest'
import { PlatformError, Status } from '@deepseek-ai/cordis-plugin-im-core'
import { signatureOf } from '../src/xml.ts'
import { mountWechat } from './mount.ts'

const envelope = [
  '<xml>',
  '<ToUserName><![CDATA[gh_test]]></ToUserName>',
  '<FromUserName><![CDATA[oPv1-2zIQr45twmvsPOpdUTHeGnI]]></FromUserName>',
  '<CreateTime>1795941000</CreateTime>',
  '<MsgType><![CDATA[text]]></MsgType>',
  '<Content><![CDATA[请只回一句：微信通了]]></Content>',
  '<MsgId>900007</MsgId>',
  '</xml>',
].join('')

/** A signed callback URL of the mounted listener. */
function signed(url: string, timestamp = '1795941000', nonce = 'nonce123', token = 'localtoken') {
  const signature = signatureOf(token, timestamp, nonce)
  const target = new URL(url)
  target.searchParams.set('signature', signature)
  target.searchParams.set('timestamp', timestamp)
  target.searchParams.set('nonce', nonce)
  return target
}

describe('WechatBot shell', () => {
  it('is identified as wechat:<appId> on platform wechat', async () => {
    const { bot } = await mountWechat()
    expect(bot.id).toBe('wechat:wx-test-appid')
    expect(bot.platform).toBe('wechat')
    expect(bot.adapterName).toBe('wechat')
    expect(bot.selfId).toBe('wx-test-appid')
  })

  it('binds the callback listener and reports itself online', async () => {
    const { bot, config } = await mountWechat()
    expect(bot.status).toBe(Status.ONLINE)
    const url = bot.callbackUrl()
    expect(url).toBeDefined()
    expect(url).toContain(config.path)
  })

  it('does not open a listener without a token', async () => {
    const { bot } = await mountWechat({ token: '' })
    expect(bot.callbackUrl()).toBeUndefined()
    expect(bot.status).not.toBe(Status.ONLINE)
  })

  it('answers the verification GET only for a signed callback', async () => {
    const { bot } = await mountWechat()
    const url = signed(bot.callbackUrl()!)
    url.searchParams.set('echostr', 'PING_OK')
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('PING_OK')

    const forged = new URL(bot.callbackUrl()!)
    forged.searchParams.set('signature', 'bad')
    forged.searchParams.set('timestamp', '1795941000')
    forged.searchParams.set('nonce', 'nonce123')
    forged.searchParams.set('echostr', 'PING_OK')
    const rejected = await fetch(forged)
    expect(rejected.status).toBe(403)
  })

  it('answers 404 outside the configured path', async () => {
    const { bot } = await mountWechat()
    const response = await fetch(new URL('/other', bot.callbackUrl()))
    expect(response.status).toBe(404)
  })

  it('acknowledges a signed POST with success and hands the envelope to intake', async () => {
    const { bot } = await mountWechat()
    const receive = vi.spyOn(bot, 'receive')
    const response = await fetch(signed(bot.callbackUrl()!), { method: 'POST', body: envelope })
    expect(await response.text()).toBe('success')
 // The acknowledgement precedes the agent turn, so intake is awaited separately.
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(1))
  })

  it('refuses outbound media', async () => {
    const { bot } = await mountWechat()
    await expect(bot.upload({ kind: 'image', src: 'https://example.com/a.png', meta: {} }, 'user:oPv1', {
      target: { chat: { id: 'user:oPv1', type: 'direct' } }, mode: 'text', report: undefined,
    } as never)).rejects.toMatchObject({ kind: 'limit' })
  })

  it('classifies unknown failures as retryable', async () => {
    const { bot } = await mountWechat()
    const error = new PlatformError('retryable', 'wrapped', { code: 44004 })
    expect(bot.classify(error)).toBe(error)
    expect(bot.classify(new Error('boom'))).toMatchObject({ kind: 'retryable' })
  })
})

describe('envelope decoding', () => {
  it('turns a text callback into one direct session', async () => {
    const { bot } = await mountWechat()
    const session = bot.sessionOf(envelope)
    expect(session).toBeDefined()
    expect(session!.type).toBe('message')
    expect(session!.event.id).toBe('900007')
    const message = session!.message!
    expect(message.chat.id).toBe('user:oPv1-2zIQr45twmvsPOpdUTHeGnI')
    expect(message.chat.type).toBe('direct')
    expect(message.sender.id).toBe('oPv1-2zIQr45twmvsPOpdUTHeGnI')
    expect(message.time).toBe(1795941000 * 1000)
 // `normalize` wraps a bare text into the mandatory paragraph.
    const paragraph = message.content.children[0]
    expect(paragraph?.children?.[0]).toMatchObject({ type: 'text', attrs: { content: '请只回一句：微信通了' } })
  })

  it('reports an image as its placeholder and URL', async () => {
    const { bot } = await mountWechat()
    const image = envelope
      .replace('<MsgType><![CDATA[text]]></MsgType>', '<MsgType><![CDATA[image]]></MsgType>')
      .replace('<Content><![CDATA[请只回一句：微信通了]]></Content>', '<PicUrl><![CDATA[https://example.com/a.png]]></PicUrl>')
    const session = bot.sessionOf(image, 1795941000 * 1000)
    const placeholder = session?.message?.content.children[0]?.children?.[0]
    expect(placeholder).toMatchObject({
      type: 'text', attrs: { content: '[图片] https://example.com/a.png' },
    })
  })

  it('ignores an envelope without a sender', async () => {
    const { bot } = await mountWechat()
    expect(bot.sessionOf('<xml></xml>')).toBeUndefined()
  })
})
