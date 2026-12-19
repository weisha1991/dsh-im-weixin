/**
 * Satori adapter for Weixin iLink bots (private chats only).
 *
 * One bot = one long-polling loop over `/ilink/bot/getupdates`; inbound messages become
 * Satori `message` sessions and outbound content is rendered through a plain-text mode
 * to `/ilink/bot/sendmessage`.
 */
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import z from '@deepseek-ai/schemastery'
import {
  Adapter,
  ElementRegistry,
  PlatformError,
  defineMode,
  h,
  normalize,
} from '@deepseek-ai/cordis-plugin-im-core'
import { WeixinIlinkClient, clientIdFor } from './ilink.js'
import {
  acquireWeixinPollingLock,
  defaultStateDir,
  readWeixinCursor,
  writeWeixinCursor,
} from './state.js'

export const PLATFORM_ID = 'weixin'
export const MESSAGE_CHAR_LIMIT = 2000

export const Config = z.object({
  appId: z.string().required().description('iLink bot id (the platform application id).'),
  token: z.string().role('secret').required().description('Weixin iLink bot_token from QR registration.'),
  baseUrl: z.string().default('https://ilinkai.weixin.qq.com').description('Weixin iLink API origin.'),
  pollTimeoutMs: z.natural().default(90_000).description('Server long-poll window in milliseconds.'),
  showTyping: z.boolean().default(true).description('Send the Weixin typing indicator after receiving a message.'),
  stateDir: z.string().default('').description('Directory for the polling cursor and lock (default $DSH_HOME/im-weixin).'),
}).description('Weixin iLink adapter settings')

const BLOCK = Object.freeze({ kind: 'block' })

function splitText(text, max) {
  if (text.length <= max) return [text]
  const out = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < Math.floor(max * 0.3)) cut = max
    out.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

export function createWeixinTextMode() {
  const elements = new ElementRegistry()
    .register('text', el => el.attrs.content)
    .register('p', (el, ctx) => [BLOCK, ...ctx.render(el.children), BLOCK])
    .register('br', () => '\n')
    .register('img', (el, ctx) => {
      const attrs = el.attrs
      const meta = {}
      if (attrs.alt !== undefined) meta.name = attrs.alt
      if (attrs.width !== undefined) meta.width = attrs.width
      if (attrs.height !== undefined) meta.height = attrs.height
      return {
        kind: 'image',
        ref: ctx.resource('image', String(attrs.src ?? ''), meta),
        alt: attrs.alt,
      }
    }, { variants: ['inline'] })

  return defineMode()({
    id: 'text',
    elements,
    limits: { 'limit.text.chars': MESSAGE_CHAR_LIMIT },
    assemble(nodes, _envelope, ctx) {
      let out = ''
      const drafts = []
      const flushText = () => {
        const text = out.trim()
        out = ''
        if (!text) return
        const parts = splitText(text, MESSAGE_CHAR_LIMIT)
        if (parts.length > 1 && ctx?.report) ctx.report.split += parts.length - 1
        for (const part of parts) drafts.push({ text: part })
      }
      for (const node of nodes) {
        if (node === BLOCK) {
          if (out && !out.endsWith('\n\n')) out += out.endsWith('\n') ? '\n' : '\n\n'
        } else if (typeof node === 'string' || typeof node === 'number') {
          out += String(node)
        } else if (node && typeof node === 'object' && node.kind === 'image') {
          flushText()
          drafts.push({ image: { ref: node.ref, alt: node.alt ?? '' } })
        } else if (node && typeof node === 'object' && typeof node.text === 'string') {
          out += node.text
        }
      }
      flushText()
      return drafts
    },
    serialize(msg) {
      const draft = msg.draft
      if (draft.image) {
        const resolved = msg.resolved.get(draft.image.ref)
        if (!resolved) throw new Error('weixin: image resource was not prepared')
        return {
          kind: 'image',
          media: { downloadParam: resolved.key, ...(resolved.extra ?? {}) },
          alt: draft.image.alt,
        }
      }
      return { text: msg.draft.text }
    },
    check(draft) {
      if (draft.image) return []
      if (!draft.text) return [{ kind: 'shape', message: 'weixin: empty message content' }]
      if (draft.text.length > MESSAGE_CHAR_LIMIT) {
        return [{ kind: 'size', key: 'limit.text.chars', limit: MESSAGE_CHAR_LIMIT, actual: draft.text.length, message: 'weixin: text is too long' }]
      }
      return []
    },
  })
}

function chatRefOf(userId, displayName) {
  return {
    id: `user:${userId}`,
    type: 'direct',
    ...(displayName ? { name: displayName } : {}),
  }
}

function userIdOf(target) {
  const chat = target?.chat
  if (!chat || chat.type !== 'direct') {
    throw new PlatformError('invalid', `weixin: only private chats are supported (got ${chat?.type ?? 'unknown'})`, { published: 'no' })
  }
  const id = String(chat.id)
  return id.startsWith('user:') ? id.slice('user:'.length) : id
}

function readReferrer(value) {
  if (!value || typeof value !== 'object') return undefined
  if (typeof value.contextToken === 'string' || typeof value.chatId === 'string') return value
  return undefined
}

function wait(ms, signal) {
  return sleep(ms, undefined, { signal }).catch(() => {})
}

function pollingBackoff(consecutiveFailures) {
  return Math.min(60_000, 1000 * 2 ** Math.min(Math.max(0, consecutiveFailures - 1), 6))
}

export class WeixinBot extends Adapter {
  static Config = Config
  static inject = ['satori', 'http']

  constructor(ctx, config) {
    const appId = String(config.appId)
    super(ctx, config, { id: `${PLATFORM_ID}:${appId}`, platform: PLATFORM_ID })
    this.selfId = appId
    this.user = { id: appId, name: 'Weixin Bot', isBot: true }
    this.stateDir = config.stateDir || defaultStateDir()
    this.stateKey = `${PLATFORM_ID}:${appId}`
    this.client = new WeixinIlinkClient({
      http: ctx.http,
      token: config.token,
      appId,
      baseUrl: config.baseUrl,
      pollTimeoutMs: config.pollTimeoutMs,
    })
    this._modes = undefined
    this.contextTokens = new Map()
    this.attachments = new Map()
    this.run = undefined

    this.defineInternalRoute('/file/:id', async (request) => {
      const key = decodeURIComponent(request.params.id)
      const attachment = this.attachments.get(key)
      if (!attachment) return new Response('not found', { status: 404 })
      try {
        const bytes = await this.client.downloadAttachment(attachment, request.signal)
        if (!bytes) return new Response('not found', { status: 404 })
        const headers = {
          'content-type': attachment.mimeType || 'application/octet-stream',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename || 'weixin-file')}`,
        }
        return new Response(bytes, { headers })
      } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), { status: 502 })
      }
    })
  }

  get modes() {
    return (this._modes ??= { text: createWeixinTextMode() })
  }

  get modeOrder() {
    return ['text']
  }

  async upload(ref, _scope, ctx) {
    if (!ref || ref.kind !== 'image') {
      throw new PlatformError(
        'invalid',
        `${this.id}: outbound media is only supported for images by the Weixin iLink provider`,
        { published: 'no' },
      )
    }
    let bytes
    if (/^(file|data):/iu.test(ref.src)) {
      // The shared resource fetcher uses http.get(), whose lowercase method trips the
      // file:/data: handlers (they compare against 'GET'); call the http service directly
      // so the method arrives in uppercase and those sources stay readable.
      const response = await this.ctx.http(ref.src, { method: 'GET', signal: ctx.signal })
      if (!response.ok) {
        throw new PlatformError('invalid', `${this.id}: image source could not be read (HTTP ${response.status})`, { published: 'no' })
      }
      bytes = Buffer.from(await response.arrayBuffer())
    } else {
      const fetched = await ctx.fetch(ref.src, ctx.signal)
      bytes = fetched && fetched.data ? Buffer.from(fetched.data) : Buffer.alloc(0)
    }
    if (bytes.length === 0) {
      throw new PlatformError('invalid', `${this.id}: image source is empty or unreadable`, { published: 'no' })
    }
    const upload = await this.client.uploadImage({
      bytes,
      toUserId: userIdOf(ctx.target),
      signal: ctx.signal,
    })
    return {
      key: upload.downloadParam,
      extra: {
        aeskeyHex: upload.aeskeyHex,
        fileSize: upload.fileSize,
        fileSizeCiphertext: upload.fileSizeCiphertext,
      },
    }
  }

  resourceScope(target) {
    return target?.chat?.id ?? 'account'
  }

  async sendPayload(payload, target, ctx) {
    if (payload && typeof payload === 'object' && payload.kind === 'image') {
      const userId = userIdOf(target)
      const referrer = readReferrer(target.referrer)
      const contextToken = referrer?.contextToken ?? this.contextTokens.get(userId)
      const clientId = clientIdFor(ctx.options?.idempotencyKey, ctx.index)
      const result = await this.client.sendImage({
        toUserId: userId,
        upload: payload.media,
        contextToken,
        clientId,
        signal: ctx.options?.signal,
      })
      return {
        id: result.messageId || clientId,
        kind: 'image',
        time: Date.now(),
        raw: result.payload,
      }
    }
    if (!payload || typeof payload !== 'object' || typeof payload.text !== 'string') {
      throw new PlatformError('invalid', 'weixin: sendPayload expects { text: string } or { kind: \'image\' }', { published: 'no' })
    }
    const userId = userIdOf(target)
    const referrer = readReferrer(target.referrer)
    const contextToken = referrer?.contextToken ?? this.contextTokens.get(userId)
    const clientId = clientIdFor(ctx.options?.idempotencyKey, ctx.index)
    const result = await this.client.sendMessage({
      toUserId: userId,
      text: payload.text,
      contextToken,
      clientId,
      signal: ctx.options?.signal,
    })
    return {
      id: result.messageId || clientId,
      kind: 'text',
      time: Date.now(),
      raw: result.payload,
    }
  }

  classify(error) {
    if (error instanceof PlatformError) return error
    const status = error?.status
    const message = error instanceof Error ? error.message : String(error)
    if (status === 401 || status === 403) {
      return new PlatformError('permission', message, { code: error?.code, published: 'no', cause: error })
    }
    if (status === 429) {
      return new PlatformError('rate-limit', message, { code: error?.code, retryAfterMs: 2_000, published: 'no', cause: error })
    }
    if (error?.retryable === true) {
      return new PlatformError('retryable', message, {
        code: error?.code,
        published: error?.published ?? 'unknown',
        cause: error,
      })
    }
    if (typeof status === 'number' && status >= 400) {
      return new PlatformError('invalid', message, { code: error?.code, published: 'no', cause: error })
    }
    return new PlatformError('fatal', message, {
      code: error?.code,
      published: error?.published ?? 'unknown',
      cause: error,
    })
  }

  rememberContextToken(userId, token) {
    if (!token) return
    this.contextTokens.delete(userId)
    this.contextTokens.set(userId, token)
    while (this.contextTokens.size > 512) {
      const first = this.contextTokens.keys().next().value
      this.contextTokens.delete(first)
    }
  }

  registerAttachment(messageId, attachment) {
    if (!attachment || (!attachment.downloadUrl && !attachment.dataBase64)) return undefined
    const key = createHash('sha256')
      .update(`${messageId}\u0000${attachment.id}`)
      .digest('hex')
      .slice(0, 24)
    this.attachments.set(key, attachment)
    if (this.attachments.size > 512) {
      const first = this.attachments.keys().next().value
      this.attachments.delete(first)
    }
    return this.getInternalUrl(`/file/${encodeURIComponent(key)}`, {
      name: attachment.filename || 'weixin-file',
      mime: attachment.mimeType || 'application/octet-stream',
    })
  }

  decodeInbound(inbound) {
    if (inbound.isGroup) return null
    const chat = chatRefOf(inbound.userId, inbound.displayName)
    const children = []
    if (inbound.text) children.push(inbound.text)
    for (const attachment of inbound.attachments) {
      const src = this.registerAttachment(inbound.id, attachment)
      if (!src) continue
      if (attachment.kind === 'image') children.push(h('img', { src, alt: attachment.filename }))
      else if (attachment.kind === 'audio') children.push(h('audio', { src }))
      else if (attachment.kind === 'video') children.push(h('video', { src }))
      else children.push(h('file', { src, name: attachment.filename }))
    }
    if (children.length === 0) children.push('[空消息]')
    const referrer = {
      chatId: inbound.userId,
      messageId: inbound.id,
      ...(inbound.contextToken ? { contextToken: inbound.contextToken } : {}),
    }
    const message = {
      id: inbound.id,
      chat,
      sender: {
        id: inbound.userId,
        ...(inbound.displayName ? { name: inbound.displayName } : {}),
      },
      content: normalize(children),
      mentions: { self: true, all: false, users: [] },
      time: inbound.timestamp,
      referrer,
      raw: inbound.raw,
    }
    return this.session({
      type: 'message',
      id: inbound.id,
      timestamp: inbound.timestamp,
      message,
      referrer,
    })
  }

  async pollLoop(signal) {
    while (!signal.aborted) {
      let lock
      try {
        lock = await acquireWeixinPollingLock({ stateDir: this.stateDir, key: this.stateKey })
      } catch (error) {
        this.ctx.logger.warn(`${this.id}: polling lock failed: ${error instanceof Error ? error.message : String(error)}`)
        await wait(5_000, signal)
        continue
      }
      if (!lock) {
        this.ctx.logger.debug?.(`${this.id}: Weixin polling is handled by another dsh process`)
        await wait(5_000, signal)
        continue
      }
      try {
        this.online()
        let consecutiveFailures = 0
        while (!signal.aborted) {
          const buf = await readWeixinCursor({ stateDir: this.stateDir, key: this.stateKey })
          let result
          try {
            result = await this.client.getUpdates({ buf, signal })
          } catch (error) {
            if (signal.aborted) return
            consecutiveFailures += 1
            const delay = pollingBackoff(consecutiveFailures)
            const message = error instanceof Error ? error.message : String(error)
            if (error?.status === 401 || error?.status === 403) this.offline(error)
            this.ctx.logger.warn(`${this.id}: Weixin getupdates failed (${consecutiveFailures}), retry in ${delay}ms: ${message}`)
            await wait(delay, signal)
            continue
          }
          consecutiveFailures = 0
          this.online()
          for (const inbound of result.messages) {
            if (signal.aborted) return
            if (inbound.isGroup) continue
            this.rememberContextToken(inbound.userId, inbound.contextToken)
            const session = this.decodeInbound(inbound)
            if (!session) continue
            if (this.config.showTyping) {
              void this.client.sendTyping({
                toUserId: inbound.userId,
                contextToken: inbound.contextToken,
                signal,
              }).catch(() => {})
            }
            await this.receive(session)
          }
          if (typeof result.buf === 'string' && result.buf.length > 0 && result.buf !== buf) {
            await writeWeixinCursor({ stateDir: this.stateDir, key: this.stateKey, buf: result.buf })
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          this.ctx.logger.warn(`${this.id}: Weixin poll loop failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        await wait(5_000, signal)
      } finally {
        await lock.release().catch(() => {})
      }
    }
  }

  async connect() {
    if (this.run) return
    const controller = new AbortController()
    const task = this.pollLoop(controller.signal)
    this.run = { controller, task }
    task.catch((error) => {
      this.ctx.logger.warn(`${this.id}: Weixin polling exited unexpectedly: ${error instanceof Error ? error.message : String(error)}`)
      this.offline(error)
    })
  }

  async disconnect() {
    const run = this.run
    if (!run) return
    this.run = undefined
    run.controller.abort(new Error('weixin: disconnected'))
    await run.task.catch(() => {})
  }
}

export default WeixinBot
