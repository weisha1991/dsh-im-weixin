import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  WeixinIlinkClient,
  beginWeixinRegistration,
  buildInboundMessage,
  clientIdFor,
  decryptWeixinCdnMedia,
  normalizeQrStatus,
  pollWeixinRegistration,
} from '../lib/ilink.js'
import {
  acquireWeixinPollingLock,
  readWeixinCursor,
  writeWeixinCursor,
} from '../lib/state.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('normalizeQrStatus maps numeric and string statuses', () => {
  assert.equal(normalizeQrStatus(0), 'pending')
  assert.equal(normalizeQrStatus(1), 'scanned')
  assert.equal(normalizeQrStatus(2), 'success')
  assert.equal(normalizeQrStatus(3), 'expired')
  assert.equal(normalizeQrStatus('scaned'), 'scanned')
  assert.equal(normalizeQrStatus('confirmed'), 'success')
  assert.equal(normalizeQrStatus('timeout'), 'expired')
  assert.equal(normalizeQrStatus('failed'), 'error')
  assert.equal(normalizeQrStatus('whatever'), 'pending')
})

test('QR registration request shape and success result', async () => {
  const calls = []
  const http = async (url, config) => {
    calls.push({ url: String(url), config })
    if (String(url).includes('get_bot_qrcode')) {
      return jsonResponse({ qrcode: 'qr-123', qrcode_img_content: 'https://example.test/qr.png', expires_in: 60 })
    }
    return jsonResponse({ status: 2, bot_token: 'tok-abc', ilink_bot_id: 'bot-xyz', ilink_user_id: 'u-owner' })
  }
  const begin = await beginWeixinRegistration({ http, baseUrl: 'https://ilink.test' })
  assert.equal(begin.qrCode, 'qr-123')
  assert.equal(begin.qrUrl, 'https://example.test/qr.png')
  assert.equal(begin.interval, 3)
  assert.match(calls[0].url, /\/ilink\/bot\/get_bot_qrcode\?bot_type=3$/)
  assert.equal(calls[0].config.headers['iLink-App-ClientVersion'], '1')

  const polled = await pollWeixinRegistration({ http, baseUrl: 'https://ilink.test', qrCode: 'qr-123' })
  assert.deepEqual(polled, { status: 'success', botToken: 'tok-abc', botId: 'bot-xyz', owner: 'u-owner' })
  assert.match(calls[1].url, /get_qrcode_status\?qrcode=qr-123$/)
})

test('QR status timeout is treated as pending', async () => {
  const http = async () => {
    const error = new Error('timeout')
    error.code = 'TIMEOUT'
    throw error
  }
  const result = await pollWeixinRegistration({ http, qrCode: 'qr-123' })
  assert.deepEqual(result, { status: 'pending', interval: 3 })
})

test('buildInboundMessage parses text, context token and group flag', () => {
  const raw = {
    id: 'm-1',
    message_type: 1,
    from_user_id: 'u-1',
    nickname: 'Alice',
    context_token: 'ctx-1',
    create_time: 1_700_000_000,
    item_list: [{ type: 1, text_item: { text: '  hello  ' } }],
  }
  const message = buildInboundMessage('bot-1', raw)
  assert.equal(message.id, 'm-1')
  assert.equal(message.text, 'hello')
  assert.equal(message.userId, 'u-1')
  assert.equal(message.displayName, 'Alice')
  assert.equal(message.contextToken, 'ctx-1')
  assert.equal(message.isGroup, false)
  assert.equal(message.timestamp, 1_700_000_000_000)

  assert.equal(buildInboundMessage('bot-1', { ...raw, message_type: 2 }), null)
  const group = buildInboundMessage('bot-1', { ...raw, room_id: 'room-1' })
  assert.equal(group.isGroup, true)
  assert.equal(group.chatId, 'room-1')
})

test('attachment parsing and AES-128-ECB decryption', async () => {
  const key = randomBytes(16)
  const cipher = createCipheriv('aes-128-ecb', key, null)
  const encrypted = Buffer.concat([cipher.update(Buffer.from('secret-image-bytes')), cipher.final()])

  const raw = {
    id: 'm-img',
    message_type: 1,
    from_user_id: 'u-1',
    item_list: [{
      type: 2,
      image_item: {
        media: {
          full_url: 'https://cdn.test/image.bin',
          aes_key: key.toString('hex'),
          mid_size: 18,
        },
      },
    }],
  }
  const message = buildInboundMessage('bot-1', raw)
  assert.equal(message.attachments.length, 1)
  const attachment = message.attachments[0]
  assert.equal(attachment.kind, 'image')
  assert.equal(attachment.downloadUrl, 'https://cdn.test/image.bin')
  assert.equal(attachment.providerMetadata.weixinAesKey, key.toString('hex'))
  assert.equal(attachment.sizeBytes, 18)
  assert.equal(decryptWeixinCdnMedia(encrypted, key.toString('base64')).toString(), 'secret-image-bytes')

  const client = new WeixinIlinkClient({
    http: async (url) => {
      assert.equal(String(url), 'https://cdn.test/image.bin')
      return new Response(encrypted, { status: 200 })
    },
    token: 'tok',
    appId: 'bot-1',
  })
  const bytes = await client.downloadAttachment(attachment)
  assert.equal(Buffer.from(bytes).toString(), 'secret-image-bytes')
})

test('getUpdates parses messages and cursor', async () => {
  let captured
  const http = async (_url, config) => {
    captured = config
    return jsonResponse({
      ret: 0,
      data: {
        get_updates_buf: 'cursor-next',
        msgs: [{
          id: 'm-1',
          message_type: 1,
          from_user_id: 'u-1',
          item_list: [{ type: 1, text_item: { text: 'hi' } }],
        }],
      },
    })
  }
  const client = new WeixinIlinkClient({ http, token: 'tok', appId: 'bot-1' })
  const result = await client.getUpdates({ buf: 'cursor-old' })
  assert.equal(result.buf, 'cursor-next')
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].text, 'hi')
  assert.equal(captured.data.get_updates_buf, 'cursor-old')
  assert.equal(captured.headers.AuthorizationType, 'ilink_bot_token')
  assert.equal(captured.headers.Authorization, 'Bearer tok')
  assert.ok(captured.headers['X-WECHAT-UIN'])
})

test('sendMessage builds the iLink body and uses deterministic client_id', async () => {
  let body
  let headers
  const http = async (_url, config) => {
    body = config.data
    headers = config.headers
    return jsonResponse({ ret: 0, msg_id: 'out-1' })
  }
  const client = new WeixinIlinkClient({ http, token: 'tok', appId: 'bot-self' })
  const id = clientIdFor('op-1', 0)
  assert.equal(id, clientIdFor('op-1', 0))
  assert.match(id, /^zcode-weixin-[0-9a-f-]{36}$/)
  const result = await client.sendMessage({ toUserId: 'u-1', text: 'a\nb', contextToken: 'ctx', clientId: id })
  assert.equal(result.messageId, 'out-1')
  assert.equal(body.base_info.channel_version, '2.0.0')
  assert.equal(body.msg.from_user_id, 'bot-self')
  assert.equal(body.msg.to_user_id, 'u-1')
  assert.equal(body.msg.context_token, 'ctx')
  assert.equal(body.msg.item_list[0].text_item.text, 'a\r\nb')
  assert.equal(headers.Authorization, 'Bearer tok')
})

test('uploadImage requests an upload URL, encrypts the bytes and reads x-encrypted-param', async () => {
  const calls = []
  const plaintext = Buffer.from('fake-image-bytes')
  const http = async (url, config) => {
    calls.push({ url: String(url), config })
    if (String(url).includes('/getuploadurl')) {
      assert.equal(config.data.media_type, 1)
      assert.equal(config.data.to_user_id, 'u-1')
      return jsonResponse({ ret: 0, upload_param: 'UP-1' })
    }
    if (String(url).includes('/c2c/upload')) {
      assert.equal(config.method, 'POST')
      assert.equal(config.headers['content-type'], 'application/octet-stream')
      return new Response(null, { status: 200, headers: { 'x-encrypted-param': 'DL-1' } })
    }
    throw new Error(`unexpected url ${url}`)
  }
  const client = new WeixinIlinkClient({ http, token: 'tok', appId: 'bot-self' })
  const uploaded = await client.uploadImage({ bytes: plaintext, toUserId: 'u-1' })
  assert.equal(uploaded.downloadParam, 'DL-1')
  assert.equal(uploaded.fileSize, plaintext.length)
  assert.equal(uploaded.fileSizeCiphertext, Math.ceil((plaintext.length + 1) / 16) * 16)
  const req = calls[0].config.data
  assert.equal(req.aeskey, uploaded.aeskeyHex)
  assert.equal(req.rawfilemd5, createHash('md5').update(plaintext).digest('hex'))
  assert.match(calls[1].url, /encrypted_query_param=UP-1&filekey=/)
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(uploaded.aeskeyHex, 'hex'), null)
  const round = Buffer.concat([decipher.update(Buffer.from(calls[1].config.data)), decipher.final()])
  assert.deepEqual(round, plaintext)
})

test('sendImage builds an IMAGE item with the CDN reference and base64 key', async () => {
  let body
  const http = async (_url, config) => {
    body = config.data
    return jsonResponse({ ret: 0, msg_id: 'img-1' })
  }
  const client = new WeixinIlinkClient({ http, token: 'tok', appId: 'bot-self' })
  const upload = { downloadParam: 'DL-1', aeskeyHex: 'ab'.repeat(16), fileSizeCiphertext: 48 }
  const result = await client.sendImage({ toUserId: 'u-1', upload, contextToken: 'ctx', clientId: 'cid-1' })
  assert.equal(result.messageId, 'img-1')
  const item = body.msg.item_list[0]
  assert.equal(item.type, 2)
  assert.equal(item.image_item.media.encrypt_query_param, 'DL-1')
  assert.equal(item.image_item.media.aes_key, Buffer.from(upload.aeskeyHex, 'ascii').toString('base64'))
  assert.equal(item.image_item.media.encrypt_type, 1)
  assert.equal(item.image_item.aeskey, upload.aeskeyHex)
  assert.equal(item.image_item.mid_size, 48)
  assert.equal(body.msg.context_token, 'ctx')
})

test('sendTyping reads typing_ticket then sends typing status', async () => {
  const paths = []
  const http = async (url, config) => {
    paths.push(String(url))
    if (String(url).includes('/getconfig')) {
      return jsonResponse({ ret: 0, data: { typing_ticket: 'ticket-1' } })
    }
    assert.equal(config.data.typing_ticket, 'ticket-1')
    assert.equal(config.data.status, 1)
    return jsonResponse({ ret: 0 })
  }
  const client = new WeixinIlinkClient({ http, token: 'tok', appId: 'bot-self' })
  assert.equal(await client.sendTyping({ toUserId: 'u-1', contextToken: 'ctx' }), true)
  assert.equal(paths.length, 2)
  assert.match(paths[0], /\/getconfig$/)
  assert.match(paths[1], /\/sendtyping$/)
})

test('cursor persistence and polling lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-weixin-state-'))
  try {
    assert.equal(await readWeixinCursor({ stateDir: dir, key: 'bot-a' }), undefined)
    await writeWeixinCursor({ stateDir: dir, key: 'bot-a', buf: 'c1' })
    assert.equal(await readWeixinCursor({ stateDir: dir, key: 'bot-a' }), 'c1')

    const lock = await acquireWeixinPollingLock({ stateDir: dir, key: 'bot-a' })
    assert.ok(lock)
    assert.equal(await acquireWeixinPollingLock({ stateDir: dir, key: 'bot-a' }), null)
    await lock.release()
    const again = await acquireWeixinPollingLock({ stateDir: dir, key: 'bot-a' })
    assert.ok(again)
    await again.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
