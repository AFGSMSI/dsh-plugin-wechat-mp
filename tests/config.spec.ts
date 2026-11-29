/** Configuration defaults of the official-account adapter. */
import { describe, expect, it } from 'vitest'
import { Config, DEFAULT_API_BASE, DEFAULT_CALLBACK_PATH, DEFAULT_CALLBACK_PORT } from '../src/config.ts'

describe('Config', () => {
  it('defaults the callback listener to the repository port and path', () => {
    const config = Config({ appId: 'wx-test-appid', appSecret: 'secret' } as never)
    expect(config.host).toBe('127.0.0.1')
    expect(config.port).toBe(DEFAULT_CALLBACK_PORT)
    expect(config.path).toBe(DEFAULT_CALLBACK_PATH)
    expect(config.apiBase).toBe(DEFAULT_API_BASE)
    expect(config.textLimit).toBe(1800)
    expect(config.token).toBe('')
  })

  it('requires appId and appSecret', () => {
    expect(() => Config({} as never)).toThrow()
  })
})
