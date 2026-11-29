/** Shared offline mount of the official-account adapter for the specs. */
import { afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import WechatBot, { Config, type WechatConfig } from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/**
 * Mount the adapter on a fresh context with an ephemeral callback port.
 * @param input - configuration overrides.
 * @param http - optional interception of the shared HTTP client; return `undefined` to let the request fail.
 * @returns The context, the mounted bot and the validated configuration.
 */
export async function mountWechat(
  input: Partial<WechatConfig> = {},
  http?: (url: URL, init: RequestInit) => Response | undefined | Promise<Response | undefined>,
) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
 // The HTTP plugin has no business in these tests: a request outside the injected handler fails the test.
  ctx.on('http/fetch', async (url, init) => {
    const answer = await http?.(url, init as unknown as RequestInit)
    if (answer) return answer
    throw new Error('unexpected network request')
  })
  const config: WechatConfig = Config({
    appId: 'wx-test-appid', appSecret: 'secret', token: 'localtoken', port: 0, ...input,
  } as WechatConfig)
  await ctx.plugin(WechatBot, config)
  const bot = ctx.bots[0] as WechatBot
  return { ctx, bot, config }
}

/** One follower conversation. */
export const follower: Target = { chat: { id: 'user:oPv1-2zIQr45twmvsPOpdUTHeGnI', type: 'direct' } }
