import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Satori, h, toText } from '@deepseek-ai/cordis-plugin-im-core'
import { mountFakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/testing'
import WeixinBot, { createWeixinTextMode } from '../lib/adapter.js'
import { weixinPlatform } from '../lib/platform.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('weixin text mode renders markdown to plain text and splits long text', async () => {
  const { ctx, bot } = await mountFakeAdapter({ modes: { text: createWeixinTextMode() } })
  try {
    const target = { chat: { id: 'user:u1', type: 'direct' } }
    const rendered = await bot.render(target, h('message', h('p', 'hello ', h('b', 'world')), h('p', 'second line')))
    assert.equal(rendered.mode, 'text')
    assert.equal(rendered.payloads.length, 1)
    assert.match(rendered.payloads[0].text, /hello world/)
    assert.match(rendered.payloads[0].text, /second line/)

    const long = await bot.render(target, 'x'.repeat(4500))
    assert.equal(long.payloads.length, 3)
    assert.ok(long.payloads.every(payload => payload.text.length <= 2000))
    assert.equal(long.report.split, 2)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('WeixinBot decodes private messages and ignores groups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-weixin-adapter-'))
  const ctx = new Context()
  await ctx.plugin(Satori)
  ctx.provide('http', async () => jsonResponse({}))
  const bot = new WeixinBot(ctx, {
    appId: 'app-1',
    token: 'tok',
    baseUrl: 'https://ilink.test',
    pollTimeoutMs: 1000,
    showTyping: false,
    stateDir: dir,
  })
  try {
    const session = bot.decodeInbound({
      id: 'm-1',
      text: 'hello',
      attachments: [],
      userId: 'u-1',
      displayName: 'Alice',
      contextToken: 'ctx-1',
      timestamp: 1_700_000_000_000,
      isGroup: false,
      raw: {},
    })
    assert.ok(session)
    assert.equal(session.type, 'message')
    assert.equal(session.event.id, 'm-1')
    assert.equal(session.message.chat.id, 'user:u-1')
    assert.equal(session.message.chat.type, 'direct')
    assert.equal(session.message.mentions.self, true)
    assert.equal(toText(session.message.content), 'hello')
    assert.equal(session.message.referrer.contextToken, 'ctx-1')
    assert.equal(session.referrer.contextToken, 'ctx-1')

    assert.equal(bot.decodeInbound({
      id: 'm-2', text: 'group', attachments: [], userId: 'u-2', chatId: 'room-1',
      timestamp: Date.now(), isGroup: true, raw: {},
    }), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WeixinBot sendPayload calls sendmessage with context token and idempotency key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-weixin-adapter-'))
  const ctx = new Context()
  await ctx.plugin(Satori)
  ctx.provide('http', async () => jsonResponse({}))
  const bot = new WeixinBot(ctx, {
    appId: 'app-1',
    token: 'tok',
    baseUrl: 'https://ilink.test',
    pollTimeoutMs: 1000,
    showTyping: false,
    stateDir: dir,
  })
  try {
    const calls = []
    bot.client.sendMessage = async (args) => {
      calls.push(args)
      return { messageId: 'out-1', payload: { ret: 0 } }
    }
    const part = await bot.sendPayload(
      { text: 'reply text' },
      { chat: { id: 'user:u-9', type: 'direct' }, referrer: { contextToken: 'ctx-9' } },
      { index: 0, options: { idempotencyKey: 'op-9' } },
    )
    assert.equal(part.id, 'out-1')
    assert.equal(part.kind, 'text')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].toUserId, 'u-9')
    assert.equal(calls[0].text, 'reply text')
    assert.equal(calls[0].contextToken, 'ctx-9')
    assert.match(calls[0].clientId, /^zcode-weixin-/)

    await assert.rejects(
      () => bot.sendPayload({ text: 'x' }, { chat: { id: 'group:r1', type: 'group' } }, { index: 0, options: {} }),
      /only private chats are supported/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('weixinPlatform provisions by QR and reports readiness', async () => {
  let qrRequested = false
  const http = async (url) => {
    if (String(url).includes('get_bot_qrcode')) {
      qrRequested = true
      return jsonResponse({ qrcode: 'qr-1', qrcode_img_content: 'https://example.test/qr', expires_in: 60 })
    }
    if (String(url).includes('get_qrcode_status')) {
      return jsonResponse({ status: 'success', bot_token: 'secret-token', ilink_bot_id: 'bot-7', ilink_user_id: 'owner-7' })
    }
    if (String(url).includes('/getconfig')) {
      return jsonResponse({ ret: 0 })
    }
    return jsonResponse({ ret: 0 })
  }
  const platform = weixinPlatform(http, { delay: async () => {} })
  assert.equal(platform.id, 'weixin')
  assert.equal(platform.satoriId('bot-7'), 'weixin:bot-7')
  const notices = []
  const provisioned = await platform.provision({
    options: { baseUrl: 'https://ilink.test', pollTimeoutMs: 90_000, showTyping: true },
    label: 'My WeChat Bot',
    signal: new AbortController().signal,
    notify: notice => notices.push(notice),
    prompt: async () => '',
  })
  assert.equal(qrRequested, true)
  assert.equal(notices[0].url, 'https://example.test/qr')
  assert.deepEqual(provisioned, { appId: 'bot-7', secret: 'secret-token', owner: 'owner-7' })

  const readiness = await platform.check(
    { appId: 'bot-7' },
    { baseUrl: 'https://ilink.test', pollTimeoutMs: 90_000, showTyping: true },
    'secret-token',
    new AbortController().signal,
  )
  assert.deepEqual(readiness, { kind: 'ready' })
})

test('weixinPlatform readiness treats ilink_user_id-required as valid token and session timeout as bad token', async () => {
  const options = { baseUrl: 'https://ilink.test', pollTimeoutMs: 90_000, showTyping: true }
  const valid = weixinPlatform(async () => jsonResponse({ ret: -2, errmsg: 'ilink_user_id required' }))
  assert.deepEqual(await valid.check({ appId: 'bot-7' }, options, 'tok', new AbortController().signal), { kind: 'ready' })

  const invalid = weixinPlatform(async () => jsonResponse({ errcode: -14, errmsg: 'session timeout' }))
  const readiness = await invalid.check({ appId: 'bot-7' }, options, 'bad', new AbortController().signal)
  assert.equal(readiness.kind, 'incomplete')
  assert.equal(readiness.issues[0].code, 'credentials')
})

test('weixin text mode renders img natively as a separate image draft', async () => {
  const { ctx, bot } = await mountFakeAdapter({ modes: { text: createWeixinTextMode() } })
  try {
    const target = { chat: { id: 'user:u1', type: 'direct' } }
    const rendered = await bot.render(target, h('message', h('p', 'look: ', h('img', { src: 'file:///tmp/x.png', alt: 'shot' }))))
    assert.equal(rendered.payloads.length, 2)
    assert.match(rendered.payloads[0].text, /look:/)
    assert.equal(rendered.payloads[1].kind, 'image')
    assert.equal(rendered.payloads[1].alt, 'shot')
    assert.match(rendered.payloads[1].media.downloadParam, /^(fake|dryrun):/)
    assert.equal(rendered.report.degraded.length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('WeixinBot uploads image bytes and sends an image payload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-weixin-adapter-'))
  const ctx = new Context()
  await ctx.plugin(Satori)
  ctx.provide('http', async () => jsonResponse({}))
  const bot = new WeixinBot(ctx, {
    appId: 'app-1',
    token: 'tok',
    baseUrl: 'https://ilink.test',
    pollTimeoutMs: 1000,
    showTyping: false,
    stateDir: dir,
  })
  try {
    const uploadCalls = []
    bot.client.uploadImage = async (args) => {
      uploadCalls.push(args)
      return { downloadParam: 'DL-9', aeskeyHex: 'cd'.repeat(16), fileSize: 3, fileSizeCiphertext: 16 }
    }
    const resolved = await bot.upload(
      { kind: 'image', src: 'https://example.test/x.png', meta: { name: 'shot' } },
      'user:u-9',
      {
        target: { chat: { id: 'user:u-9', type: 'direct' } },
        signal: new AbortController().signal,
        fetch: async () => ({ data: new Uint8Array([1, 2, 3]), mime: 'image/png' }),
      },
    )
    assert.equal(resolved.key, 'DL-9')
    assert.equal(resolved.extra.aeskeyHex, 'cd'.repeat(16))
    assert.equal(uploadCalls.length, 1)
    assert.equal(uploadCalls[0].toUserId, 'u-9')
    assert.deepEqual([...uploadCalls[0].bytes], [1, 2, 3])

    const calls = []
    bot.client.sendImage = async (args) => {
      calls.push(args)
      return { messageId: 'img-out-1', payload: { ret: 0 } }
    }
    const part = await bot.sendPayload(
      { kind: 'image', media: { downloadParam: resolved.key, ...resolved.extra }, alt: 'shot' },
      { chat: { id: 'user:u-9', type: 'direct' }, referrer: { contextToken: 'ctx-9' } },
      { index: 0, options: { idempotencyKey: 'op-9' } },
    )
    assert.equal(part.id, 'img-out-1')
    assert.equal(part.kind, 'image')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].toUserId, 'u-9')
    assert.equal(calls[0].upload.downloadParam, 'DL-9')
    assert.equal(calls[0].contextToken, 'ctx-9')
    assert.match(calls[0].clientId, /^zcode-weixin-/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
