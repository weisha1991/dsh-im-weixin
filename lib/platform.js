/**
 * `im-connector-weixin` — registers the `weixin` platform with dsh's IM connector.
 *
 * QR provisioning drives the same iLink endpoints as ZCode's Weixin registration:
 * `get_bot_qrcode?bot_type=3` → poll `get_qrcode_status` → `bot_token`.
 */
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import z from '@deepseek-ai/schemastery'
import WeixinBot from './adapter.js'
import {
  DEFAULT_BASE_URL,
  IlinkError,
  WeixinIlinkClient,
  beginWeixinRegistration,
  pollWeixinRegistration,
} from './ilink.js'

export const PLATFORM_ID = 'weixin'
export const name = 'im-connector-weixin'
export const inject = ['imConnector', 'http']
export const Config = z.object({}).description('Weixin IM platform (no plugin configuration)')

export const WeixinBotOptions = z.object({
  baseUrl: z.string().default(DEFAULT_BASE_URL).description('Weixin iLink API origin.'),
  pollTimeoutMs: z.natural().default(90_000).description('Long-poll window in milliseconds.'),
  showTyping: z.boolean().default(true).description('Send Weixin typing indicators while a message is processed.'),
  workspaceScope: z.union(['all', 'single']).default('all')
    .description('Project access scope: all allows /workspace to switch among registered workspaces; single locks to the configured working directory.'),
  replyMode: z.union(['assistant_changes', 'assistant_toolcalls_changes', 'summary_changes']).default('assistant_changes')
    .description('Reply granularity: assistant_changes = standard (text + changes); assistant_toolcalls_changes = full (also tool calls); summary_changes = last assistant text + changes.'),
}).description('Weixin bot options')

function delay(ms, signal) {
  return sleep(ms, undefined, { signal }).catch(() => {
    signal.throwIfAborted()
  })
}

export function fallbackAppIdForToken(token) {
  return `wx-${createHash('sha256').update(String(token)).digest('hex').slice(0, 16)}`
}

/**
 * The `weixin` platform registration for `ctx.imConnector.registerPlatform`.
 * @param {Function} http dsh `ctx.http`.
 */
export function weixinPlatform(http, options = {}) {
  const wait = options.delay ?? delay
  return {
    id: PLATFORM_ID,
    options: WeixinBotOptions,
    adapter: WeixinBot,
    satoriId: appId => `${PLATFORM_ID}:${appId}`,
    adapterConfig(bot, resolved, secret) {
      return {
        appId: bot.appId,
        token: secret,
        baseUrl: resolved.baseUrl,
        pollTimeoutMs: resolved.pollTimeoutMs,
        showTyping: resolved.showTyping,
      }
    },
    async provision(session) {
      const baseUrl = session.options.baseUrl
      const registration = await beginWeixinRegistration({
        http,
        baseUrl,
        signal: session.signal,
      })
      session.notify({
        message: 'Scan the QR code with WeChat to add this bot.',
        url: registration.qrUrl,
      })
      const deadline = registration.expiresAt
      for (;;) {
        const waitMs = Math.max(0, Math.min(registration.interval * 1000, deadline - Date.now()))
        if (waitMs > 0) await wait(waitMs, session.signal)
        if (Date.now() >= deadline) {
          const error = new Error('Weixin QR code expired')
          error.code = 'expired'
          throw error
        }
        const result = await pollWeixinRegistration({
          http,
          baseUrl,
          qrCode: registration.qrCode,
          signal: session.signal,
        })
        if (result.status === 'success') {
          return {
            appId: result.botId || fallbackAppIdForToken(result.botToken),
            secret: result.botToken,
            ...(result.owner ? { owner: result.owner } : {}),
          }
        }
        if (result.status === 'expired') {
          const error = new Error('Weixin QR code expired')
          error.code = 'expired'
          throw error
        }
        if (result.status === 'error') {
          const error = new Error(result.message || 'Weixin login failed')
          error.code = 'error'
          throw error
        }
      }
    },
    async check(bot, resolved, secret, signal) {
      const client = new WeixinIlinkClient({
        http,
        token: secret,
        appId: bot.appId,
        baseUrl: resolved.baseUrl,
        pollTimeoutMs: resolved.pollTimeoutMs,
      })
      try {
        // iLink's /getconfig requires ilink_user_id for its normal answer; calling it
        // without one is a safe token probe: a valid bot token gets ret -2
        // ("ilink_user_id required"), an invalid/expired one gets errcode -14
        // ("session timeout").
        await client.getConfig({ signal, timeoutMs: 15_000 })
        return { kind: 'ready' }
      } catch (error) {
        if (error instanceof IlinkError) {
          const message = error.message || ''
          if (error.code === -2 || /ilink_user_id required/i.test(message)) {
            return { kind: 'ready' }
          }
          if (error.status === 401 || error.status === 403
            || error.code === -14 || /session timeout/i.test(message)) {
            return {
              kind: 'incomplete',
              issues: [{
                code: 'credentials',
                message: 'Weixin iLink rejected the bot token.',
              }],
            }
          }
        }
        return {
          kind: 'unknown',
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

export function apply(ctx) {
  ctx.effect(
    () => ctx.imConnector.registerPlatform(weixinPlatform(ctx.http)),
    'imConnector.registerPlatform(weixin)',
  )
}
