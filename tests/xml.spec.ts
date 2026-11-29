/** The callback signature rule and the flat XML reader. */
import { describe, expect, it } from 'vitest'
import { readXml, signatureOf } from '../src/xml.ts'

describe('signatureOf', () => {
  it('sorts the triple lexicographically before hashing', () => {
 // sha1('1600000000' + 'localtoken' + 'nonce123') — the order WeChat signs.
    expect(signatureOf('localtoken', '1600000000', 'nonce123')).toBe('e4fe94aa22e52a98ab91b1fb39f7df1ec8c4a39b')
  })

  it('is independent of the argument order', () => {
    expect(signatureOf('nonce123', 'localtoken', '1600000000')).toBe(signatureOf('localtoken', '1600000000', 'nonce123'))
  })
})

describe('readXml', () => {
 const envelope = [
    '<xml>',
    '<ToUserName><![CDATA[gh_test]]></ToUserName>',
    '<FromUserName><![CDATA[oPv1-2zIQr45twmvsPOpdUTHeGnI]]></FromUserName>',
    '<CreateTime>1600000000</CreateTime>',
    '<MsgType><![CDATA[text]]></MsgType>',
    '<Content><![CDATA[请只回一句：微信通了]]></Content>',
    '<MsgId>900007</MsgId>',
    '</xml>',
  ].join('')

  it('reads CDATA free text', () => {
    expect(readXml(envelope, 'Content')).toBe('请只回一句：微信通了')
  })

  it('reads plain elements', () => {
    expect(readXml(envelope, 'CreateTime')).toBe('1600000000')
  })

  it('returns undefined for an absent element', () => {
    expect(readXml(envelope, 'Recognition')).toBeUndefined()
  })
})
