import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Satori, toText } from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../lib/adapter.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('WeixinBot polls getupdates, receives a Satori message, and sends a reply through sendmessage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-weixin-poll-'))
  const sent = []
  let first = true
  const http = async (url, config) => {
    const target = String(url)
    if (target.endsWith('/getupdates')) {
      if (first) {
        first = false
        return jsonResponse({
          ret: 0,
          data: {
            get_updates_buf: 'cursor-1',
            msgs: [{
              id: 'm-in-1',
              message_type: 1,
              from_user_id: 'u-1',
              nickname: 'Alice',
              context_token: 'ctx-in-1',
              create_time: 1_700_000_000,
              item_list: [{ type: 1, text_item: { text: 'hello bot' } }],
            }],
          },
        })
      }
      await new Promise((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (config.signal?.aborted) abort()
        else config.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    if (target.endsWith('/sendmessage')) {
      sent.push(config.data)
      return jsonResponse({ ret: 0, msg_id: 'out-1' })
    }
    return jsonResponse({ ret: 0 })
  }

  const ctx = new Context()
  await ctx.plugin(Satori)
  ctx.provide('http', http)
  const received = new Promise((resolve) => {
    ctx.on('message', session => resolve(session))
  })
  const fiber = ctx.plugin(WeixinBot, {
    appId: 'bot-app',
    token: 'tok',
    baseUrl: 'https://ilink.test',
    pollTimeoutMs: 500,
    showTyping: false,
    stateDir: dir,
  })
  try {
    await fiber.await()
    const session = await Promise.race([
      received,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for message')), 3000)),
    ])
    assert.equal(session.type, 'message')
    assert.equal(session.message.chat.id, 'user:u-1')
    assert.equal(toText(session.message.content), 'hello bot')
    assert.equal(session.message.referrer.contextToken, 'ctx-in-1')

    const bot = ctx.bots.find(candidate => candidate.id === 'weixin:bot-app')
    assert.ok(bot)
    const result = await bot.send(
      { chat: { id: 'user:u-1', type: 'direct' }, referrer: { contextToken: 'ctx-in-1' } },
      'reply from bot',
      { idempotencyKey: 'op-1' },
    )
    assert.equal(result.handle.parts.length, 1)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].msg.to_user_id, 'u-1')
    assert.equal(sent[0].msg.context_token, 'ctx-in-1')
    assert.equal(sent[0].msg.item_list[0].text_item.text, 'reply from bot')
  } finally {
    await fiber.dispose().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
