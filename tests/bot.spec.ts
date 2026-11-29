/** The adapter shell: identity, lifecycle, callback verification and envelope decoding. */
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

describe('outbound send', () => {
  /** A publication context with no cancellation. */
  const sendCtx = { options: {} } as never

  it('retries a dropped request instead of leaving the receipt uncertain', async () => {
    let sends = 0
    const { bot } = await mountWechat({}, (url) => {
      if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'tok', expires_in: 7200 })
      sends += 1
 // The first attempt is the `fetch failed` that used to end as an `uncertain` receipt.
      if (sends === 1) throw new TypeError('fetch failed')
      return Response.json({ errcode: 0, errmsg: 'ok', msgid: 42 })
    })
    const part = await bot.sendPayload({ msgtype: 'text', text: { content: '你好' } },
      { chat: { id: 'user:oPv1-2zIQr45twmvsPOpdUTHeGnI', type: 'direct' as const } }, sendCtx)
    expect(sends).toBe(2)
    expect(part.id).toBe('42')
  })

  it('does not retry a platform refusal', async () => {
    let sends = 0
    const { bot } = await mountWechat({}, (url) => {
      if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'tok', expires_in: 7200 })
      sends += 1
      return Response.json({ errcode: 44004, errmsg: 'empty content' })
    })
    await expect(bot.sendPayload({ msgtype: 'text', text: { content: '' } },
      { chat: { id: 'user:oPv1-2zIQr45twmvsPOpdUTHeGnI', type: 'direct' as const } }, sendCtx))
      .rejects.toMatchObject({ kind: 'retryable', code: 44004 })
    expect(sends).toBe(1)
  })

  it('refreshes a stale token and sends once more', async () => {
    let sends = 0
    const tokens = ['stale', 'fresh']
    const { bot } = await mountWechat({}, (url) => {
      if (url.pathname.endsWith('/token')) return Response.json({ access_token: tokens.shift(), expires_in: 7200 })
      sends += 1
 // The cached token is rejected once, then the refreshed one succeeds.
      return Response.json(sends === 1 ? { errcode: 40001, errmsg: 'invalid credential' } : { errcode: 0, msgid: 7 })
    })
    const part = await bot.sendPayload({ msgtype: 'text', text: { content: '你好' } },
      { chat: { id: 'user:oPv1-2zIQr45twmvsPOpdUTHeGnI', type: 'direct' as const } }, sendCtx)
    expect(sends).toBe(2)
    expect(part.id).toBe('7')
  })
  it('writes a JSON line trace when logFile is set', async () => {
    const logFile = join(tmpdir(), `wechat-trace-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`)
    const { bot } = await mountWechat({ logFile }, (url) => {
      if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'tok', expires_in: 7200 })
      return Response.json({ errcode: 0, msgid: 9 })
    })
    await bot.sendPayload({ msgtype: 'text', text: { content: '追踪' } },
      { chat: { id: 'user:oPv1-2zIQr45twmvsPOpdUTHeGnI', type: 'direct' as const } }, sendCtx)
    const trace = readFileSync(logFile, 'utf8')
    expect(trace).toContain('"event":"sent"')
    expect(trace).toContain('"chars":2')
  })
  it('refuses locally once the five-message budget is spent', async () => {
    let sends = 0
    const { bot } = await mountWechat({}, (url) => {
      if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'tok', expires_in: 7200 })
      sends += 1
      return Response.json({ errcode: 0, msgid: sends })
    })
    const target = { chat: { id: 'user:oPv1-2zIQr45twmvsPOpdUTHeGnI', type: 'direct' as const } }
    for (let i = 0; i < 5; i++) {
      await bot.sendPayload({ msgtype: 'text', text: { content: `第${i + 1}条` } }, target, sendCtx)
    }
    await expect(bot.sendPayload({ msgtype: 'text', text: { content: '第6条' } }, target, sendCtx))
      .rejects.toMatchObject({ kind: 'permission', code: 45047 })
 // The sixth part never reaches the API: the local counter already knows the answer.
    expect(sends).toBe(5)
  })

  it('opens a fresh budget when the follower writes again', async () => {
    let sends = 0
    const { bot } = await mountWechat({}, (url) => {
      if (url.pathname.endsWith('/token')) return Response.json({ access_token: 'tok', expires_in: 7200 })
      sends += 1
      return Response.json({ errcode: 0, msgid: sends })
    })
    const target = { chat: { id: 'user:oPv1-2zIQr45twmvsPOpdUTHeGnI', type: 'direct' as const } }
    for (let i = 0; i < 5; i++) {
      await bot.sendPayload({ msgtype: 'text', text: { content: `第${i + 1}条` } }, target, sendCtx)
    }
    const receive = vi.spyOn(bot, 'receive').mockResolvedValue(undefined as never)
    await bot.accept(envelope)
    expect(receive).toHaveBeenCalledTimes(1)
    const part = await bot.sendPayload({ msgtype: 'text', text: { content: '新一轮' } }, target, sendCtx)
    expect(part.id).toBe('6')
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
