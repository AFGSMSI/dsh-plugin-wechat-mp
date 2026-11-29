/** The text mode: chunking on line boundaries and the 客服消息 body it serializes. */
import { describe, expect, it } from 'vitest'
import { h } from '@deepseek-ai/satori-element'
import { chunkText, recipientOf } from '../src/mode.ts'
import { mountWechat, follower } from './mount.ts'

describe('chunkText', () => {
  it('keeps a short answer whole', () => {
    expect(chunkText('一句话', 20)).toEqual(['一句话'])
  })

  it('cuts on the last newline of the window', () => {
    const chunks = chunkText('一二三四五六七八九十\n甲乙丙丁戊己庚辛壬癸', 20)
    expect(chunks).toEqual(['一二三四五六七八九十', '甲乙丙丁戊己庚辛壬癸'])
  })

  it('cuts exactly at the limit when no newline is near', () => {
    const chunks = chunkText('x'.repeat(30), 20)
    expect(chunks[0]).toBe('x'.repeat(20))
    expect(chunks[1]).toBe('x'.repeat(10))
  })

  it('drops the newlines a chunk would otherwise start with', () => {
    const chunks = chunkText(`${'x'.repeat(20)}\n\n下一步`, 20)
    expect(chunks).toEqual(['x'.repeat(20), '下一步'])
  })
  it('cuts on bytes even when the character window would allow more', () => {
 // 客服消息 caps at 2048 UTF-8 bytes; 700 汉字 is 2100 bytes and must not leave in one body.
    const chunks = chunkText('汉'.repeat(700), 1800, 1900)
    expect(chunks.length).toBe(2)
    for (const chunk of chunks) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(1900)
    expect(chunks.join('')).toBe('汉'.repeat(700))
  })

  it('never cuts inside a surrogate pair', () => {
    const chunks = chunkText('😀'.repeat(500), 1800, 1900)
    for (const chunk of chunks) expect(chunk).not.toMatch(/\uD800|\uDC00/)
  })
})

describe('recipientOf', () => {
  it('strips the user: prefix of the chat id', () => {
    expect(recipientOf(follower)).toEqual({ touser: 'oPv1-2zIQr45twmvsPOpdUTHeGnI' })
  })
})

describe('the text mode through the pipeline', () => {
  it('addresses one text body to the follower', async () => {
    const { bot } = await mountWechat()
    const result = await bot.render(follower, h.text('微信通了'))
    expect(result.mode).toBe('text')
    expect(result.payloads).toEqual([{
      touser: 'oPv1-2zIQr45twmvsPOpdUTHeGnI', msgtype: 'text', text: { content: '微信通了' },
    }])
  })

  it('splits a long answer into parts that fit the window', async () => {
    const { bot } = await mountWechat({ textLimit: 20 })
    const result = await bot.render(follower, h.text(`第一段内容比较长一点\n${'x'.repeat(24)}\n最后一段`))
    expect(result.payloads.length).toBe(3)
    for (const payload of result.payloads) {
      const body = payload as { text: { content: string } }
      expect(body.text.content.length).toBeLessThanOrEqual(20)
    }
  })

  it('keeps a very long answer inside the five-message budget', async () => {
    const { bot } = await mountWechat({ textLimit: 20, maxParts: 3 })
    const result = await bot.render(follower, h.text(Array.from({ length: 10 }, () => 'x'.repeat(20)).join('\n')))
    expect(result.payloads.length).toBe(3)
    const last = result.payloads[2] as { text: { content: string } }
    expect(last.text.content).toContain('已省略')
    expect(Buffer.byteLength(last.text.content)).toBeLessThanOrEqual(2000)
  })

  it('renders paragraphs and line breaks as newlines', async () => {
    const { bot } = await mountWechat()
    const result = await bot.render(follower, h('message', {}, [h('p', {}, [h.text('上')]), h('p', {}, [h.text('下')])]))
    const body = result.payloads[0] as { text: { content: string } }
    expect(body.text.content).toBe('上\n下')
  })
})
