/**
 * Weixin iLink bot protocol client.
 *
 * Ported from ZCode's Apache-2.0 Weixin provider/registration implementation
 * (packages/services/src/bots/providers/weixinProvider.ts and weixinRegistration.ts),
 * adapted to take a dsh `http` client (so dsh's proxy policy and tests apply) and to
 * expose plain JS values for the dsh Satori adapter.
 */
import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const API_PREFIX = '/ilink/bot'
export const CHANNEL_VERSION = '2.0.0'

export const LOGIN_INTERVAL_SECONDS = 3
export const LOGIN_EXPIRE_SECONDS = 120
export const LOGIN_REQUEST_TIMEOUT_MS = 30_000
export const GET_UPDATES_TIMEOUT_MS = 90_000
export const SEND_TIMEOUT_MS = 30_000

const WEIXIN_MESSAGE_TYPE_BOT = 2
const WEIXIN_MESSAGE_STATE_FINISH = 2
const WEIXIN_CDN_AES_ALGORITHM = 'aes-128-ecb'
export const WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

export class IlinkError extends Error {
  constructor(message, init = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'IlinkError'
    this.status = init.status
    this.code = init.code
    this.retryable = init.retryable === true
    this.published = init.published ?? 'unknown'
    this.timeout = init.timeout === true
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record, key) {
  const value = record?.[key]
  return typeof value === 'string' ? value : ''
}

function readNumber(record, key) {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readNumberOrString(record, key) {
  const value = record?.[key]
  if (typeof value === 'string') return value
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function unwrapData(payload) {
  if (!isRecord(payload)) return payload
  if ('data' in payload) return payload.data
  return payload
}

function mergeData(payload) {
  if (!isRecord(payload)) return {}
  return isRecord(payload.data) ? { ...payload, ...payload.data } : payload
}

function normalizeCrlf(text) {
  return String(text).replace(/\r\n|\r|\n/g, '\r\n')
}

export function buildWeixinText(message) {
  return normalizeCrlf(message)
}

function buildRandomWechatUin() {
  return Buffer.from(String(randomInt(0, 0x1_0000_0000)), 'utf8').toString('base64')
}

function buildHeaders(token) {
  return {
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${token}`,
    'X-WECHAT-UIN': buildRandomWechatUin(),
  }
}

function appendBaseInfo(body) {
  if (!isRecord(body)) return body
  return {
    base_info: { channel_version: CHANNEL_VERSION },
    ...body,
  }
}

/**
 * One JSON request over dsh's HTTP client. Non-2xx responses throw IlinkError with status.
 * @param {Function} http dsh `ctx.http` (or a test double).
 */
async function requestJson(http, url, options = {}) {
  const {
    method = 'GET',
    body,
    headers = {},
    signal,
    timeoutMs = LOGIN_REQUEST_TIMEOUT_MS,
  } = options
  const config = {
    method,
    headers,
    signal,
    timeout: timeoutMs,
  }
  if (body !== undefined) config.data = body

  let response
  try {
    response = await http(url, config)
  } catch (error) {
    const name = error?.name
    const code = error?.code
    const timeout = code === 'TIMEOUT' || name === 'TimeoutError' || name === 'AbortError'
    throw new IlinkError(
      `Weixin iLink request failed: ${error?.message ?? String(error)}`,
      { retryable: true, timeout, cause: error },
    )
  }

  let text = ''
  try {
    text = await response.text()
  } catch (error) {
    throw new IlinkError('Weixin iLink response body could not be read', {
      status: response.status, retryable: true, published: 'unknown', cause: error,
    })
  }
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }

  if (!response.ok) {
    const message = isRecord(payload)
      ? (readString(payload, 'errmsg') || readString(payload, 'message') || `HTTP ${response.status}`)
      : `HTTP ${response.status}`
    throw new IlinkError(`Weixin iLink request failed: ${message}`, {
      status: response.status,
      code: isRecord(payload) ? (payload.errcode ?? payload.ret ?? undefined) : undefined,
      retryable: response.status >= 500 || response.status === 429,
      published: 'no',
    })
  }
  if (!isRecord(payload)) {
    throw new IlinkError('Weixin iLink response is not a JSON object', {
      status: response.status, retryable: true, published: 'unknown',
    })
  }
  const ret = readNumber(payload, 'ret')
  const errcode = readNumber(payload, 'errcode')
  if ((ret !== null && ret !== 0) || (errcode !== null && errcode !== 0)) {
    const message = readString(payload, 'errmsg') || readString(payload, 'message')
      || `ret=${ret ?? ''} errcode=${errcode ?? ''}`.trim()
    throw new IlinkError(`Weixin iLink request failed: ${message}`, {
      status: response.status,
      code: errcode ?? ret ?? undefined,
      retryable: false,
      published: 'no',
    })
  }
  return payload
}

// ---------------------------------------------------------------------------------------------------------------
// Registration (QR login)

export function normalizeQrStatus(status) {
  if (typeof status === 'number') {
    if (status === 0) return 'pending'
    if (status === 1) return 'scanned'
    if (status === 2) return 'success'
    if (status === 3 || status === 4) return 'expired'
  }
  if (typeof status !== 'string' || !status) return 'pending'
  const normalized = status.toLowerCase()
  if (['confirmed', 'confirm', 'authorized', 'success', 'ok'].includes(normalized)) return 'success'
  if (['scaned', 'scanned', 'scan', 'confirmed_wait'].includes(normalized)) return 'scanned'
  if (['expired', 'timeout', 'cancel', 'cancelled', 'canceled'].includes(normalized)) return 'expired'
  if (['error', 'failed', 'fail'].includes(normalized)) return 'error'
  return 'pending'
}

/**
 * Start a Weixin bot QR login.
 * @returns {{qrCode: string, qrUrl: string, interval: number, expiresAt: number}}
 */
export async function beginWeixinRegistration({
  http, baseUrl = DEFAULT_BASE_URL, signal, timeoutMs = LOGIN_REQUEST_TIMEOUT_MS,
} = {}) {
  const base = String(baseUrl).replace(/\/+$/u, '')
  const payload = await requestJson(http, `${base}${API_PREFIX}/get_bot_qrcode?bot_type=3`, {
    method: 'GET',
    headers: { 'iLink-App-ClientVersion': '1' },
    signal,
    timeoutMs,
  })
  const data = mergeData(payload)
  const qrCode = readString(data, 'qrcode') || readString(data, 'qr_code')
  const qrUrl = readString(data, 'qrcode_img_content') || readString(data, 'qrcode_url') || qrCode
  if (!qrCode || !qrUrl) throw new IlinkError('Weixin login did not return a QR code.', { published: 'no' })
  const expireSeconds = readNumber(data, 'expires_in') ?? LOGIN_EXPIRE_SECONDS
  return {
    qrCode,
    qrUrl,
    interval: LOGIN_INTERVAL_SECONDS,
    expiresAt: Date.now() + expireSeconds * 1000,
  }
}

/**
 * Poll a Weixin QR login.
 * @returns {{status: 'pending'|'scanned', interval: number}
 *   | {status: 'success', botToken: string, botId?: string, owner?: string}
 *   | {status: 'expired'|'error', message?: string}}
 */
export async function pollWeixinRegistration({
  http, baseUrl = DEFAULT_BASE_URL, qrCode, signal, timeoutMs = LOGIN_REQUEST_TIMEOUT_MS,
} = {}) {
  const base = String(baseUrl).replace(/\/+$/u, '')
  let payload
  try {
    payload = await requestJson(
      http,
      `${base}${API_PREFIX}/get_qrcode_status?qrcode=${encodeURIComponent(qrCode)}`,
      { method: 'GET', headers: { 'iLink-App-ClientVersion': '1' }, signal, timeoutMs },
    )
  } catch (error) {
    if (signal?.aborted) throw error
    // Weixin's status endpoint may hang while the phone confirms; a timeout is not failure.
    if (error instanceof IlinkError && error.timeout) {
      return { status: 'pending', interval: LOGIN_INTERVAL_SECONDS }
    }
    throw error
  }
  const data = mergeData(payload)
  const status = normalizeQrStatus(data.status ?? data.qrcode_status ?? data.qr_status)
  if (status === 'success') {
    const botToken = readString(data, 'bot_token') || readString(data, 'token')
    if (!botToken) return { status: 'error', message: 'Weixin login succeeded but did not return bot_token.' }
    // The iLink response may or may not carry the scanning user's id; accept common field names.
    const owner = nonEmpty(data.ilink_user_id)
      ?? nonEmpty(data.ilink_user_openid)
      ?? nonEmpty(data.user_id)
      ?? nonEmpty(data.openid)
      ?? nonEmpty(data.user_openid)
      ?? nonEmpty(data.owner)
    return {
      status: 'success',
      botToken,
      botId: readString(data, 'ilink_bot_id') || readString(data, 'bot_id') || undefined,
      ...(owner ? { owner } : {}),
    }
  }
  if (status === 'expired') return { status: 'expired' }
  if (status === 'error') return { status: 'error', message: readString(data, 'errmsg') || 'Weixin login failed.' }
  return { status, interval: LOGIN_INTERVAL_SECONDS }
}

// ---------------------------------------------------------------------------------------------------------------
// Message parsing

function parseWeixinAesKey(value) {
  const trimmed = String(value).trim()
  if (/^[a-f0-9]{32}$/iu.test(trimmed)) return Buffer.from(trimmed, 'hex')
  try {
    const decoded = Buffer.from(trimmed, 'base64')
    if (decoded.length === 16) return decoded
    const decodedText = decoded.toString('utf8').trim()
    if (/^[a-f0-9]{32}$/iu.test(decodedText)) return Buffer.from(decodedText, 'hex')
  } catch {
    return null
  }
  return null
}

export function decryptWeixinCdnMedia(data, aesKey) {
  const key = parseWeixinAesKey(aesKey)
  if (!key) throw new IlinkError('Weixin attachment AES key is invalid.', { published: 'no' })
  try {
    const decipher = createDecipheriv(WEIXIN_CDN_AES_ALGORITHM, key, null)
    return Buffer.concat([decipher.update(data), decipher.final()])
  } catch (error) {
    throw new IlinkError('Weixin attachment could not be decrypted.', { published: 'no', cause: error })
  }
}

function readWeixinTextItem(item) {
  if (!isRecord(item)) return ''
  const textItem = isRecord(item.text_item) ? item.text_item : null
  return readString(textItem, 'text') || readString(item, 'text') || readString(item, 'content')
}

function inferMimeTypeFromFilename(filename) {
  if (/\.svg$/iu.test(filename)) return 'image/svg+xml'
  if (/\.png$/iu.test(filename)) return 'image/png'
  if (/\.jpe?g$/iu.test(filename)) return 'image/jpeg'
  if (/\.gif$/iu.test(filename)) return 'image/gif'
  if (/\.webp$/iu.test(filename)) return 'image/webp'
  return ''
}

function inferWeixinAttachmentKind(item) {
  if (isRecord(item.image_item)) return 'image'
  const explicit = readString(item, 'kind') || readString(item, 'media_type') || readString(item, 'mediaType') || readString(item, 'type_name')
  const mimeType = readString(item, 'mime_type') || readString(item, 'mimeType')
  const filename = readString(item, 'filename') || readString(item, 'file_name') || readString(item, 'name')
  const normalized = `${explicit} ${mimeType} ${filename}`.toLowerCase()
  if (normalized.includes('image') || normalized.includes('photo') || normalized.includes('picture')
    || /\.(svg|png|jpe?g|gif|webp|heic|bmp)$/iu.test(filename)) return 'image'
  if (normalized.includes('audio') || normalized.includes('voice')) return 'audio'
  if (normalized.includes('video')) return 'video'
  return 'file'
}

function readWeixinAttachmentItem(item, index) {
  if (!isRecord(item)) return null
  if (readWeixinTextItem(item)) return null
  const media =
    isRecord(item.image_item) ? item.image_item :
      isRecord(item.file_item) ? item.file_item :
        isRecord(item.video_item) ? item.video_item :
          isRecord(item.audio_item) ? item.audio_item :
            isRecord(item.media_item) ? item.media_item :
              item
  const mediaPayload = isRecord(media.media) ? media.media : null
  const mediaSource = mediaPayload ? { ...media, ...mediaPayload } : media
  const providerFileId =
    readNumberOrString(mediaSource, 'file_id') ||
    readNumberOrString(mediaSource, 'fileId') ||
    readNumberOrString(mediaSource, 'media_id') ||
    readNumberOrString(mediaSource, 'mediaId') ||
    readNumberOrString(mediaSource, 'id') ||
    readNumberOrString(mediaSource, 'encrypt_query_param') ||
    readNumberOrString(mediaSource, 'encryptQueryParam') ||
    readNumberOrString(mediaSource, 'media') ||
    readNumberOrString(mediaSource, 'md5')
  const downloadUrl =
    readString(mediaSource, 'url') ||
    readString(mediaSource, 'download_url') ||
    readString(mediaSource, 'downloadUrl') ||
    readString(mediaSource, 'full_url') ||
    readString(mediaSource, 'fullUrl')
  const dataBase64 =
    readString(mediaSource, 'data_base64') ||
    readString(mediaSource, 'dataBase64') ||
    readString(mediaSource, 'base64')
  if (!providerFileId && !downloadUrl && !dataBase64) return null
  const kind = inferWeixinAttachmentKind({ ...item, ...mediaSource })
  const filename =
    readString(mediaSource, 'filename') ||
    readString(mediaSource, 'file_name') ||
    readString(mediaSource, 'name') ||
    (kind === 'image' ? `weixin-image-${index + 1}.jpg` : `weixin-attachment-${index + 1}`)
  const mimeType =
    readString(mediaSource, 'mime_type') ||
    readString(mediaSource, 'mimeType') ||
    inferMimeTypeFromFilename(filename) ||
    (kind === 'image' ? 'image/jpeg' : kind === 'audio' ? 'audio/mpeg' : kind === 'video' ? 'video/mp4' : 'application/octet-stream')
  const sizeBytes =
    readNumber(mediaSource, 'size') ??
    readNumber(mediaSource, 'sizeBytes') ??
    readNumber(mediaSource, 'file_size') ??
    readNumber(mediaSource, 'len') ??
    readNumber(mediaSource, 'mid_size')
  const aesKey =
    readString(mediaSource, 'aes_key') ||
    readString(mediaSource, 'aesKey') ||
    readString(mediaSource, 'aeskey')
  return {
    id: providerFileId || downloadUrl || `weixin-${index + 1}`,
    kind,
    filename,
    mimeType,
    ...(sizeBytes ? { sizeBytes } : {}),
    ...(providerFileId ? { providerFileId } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(dataBase64 ? { dataBase64 } : {}),
    ...(aesKey ? { providerMetadata: { weixinAesKey: aesKey } } : {}),
  }
}

function readWeixinDirectAttachment(item, index) {
  if (!isRecord(item)) return null
  const kind = readString(item, 'kind')
  if (!['image', 'audio', 'video', 'file'].includes(kind)) return null
  const id = readString(item, 'id') || `weixin-${index + 1}`
  const filename = readString(item, 'filename') || `${id}.${kind}`
  const mimeType = readString(item, 'mimeType') || readString(item, 'mime_type')
    || (kind === 'image' ? 'image/jpeg' : kind === 'audio' ? 'audio/mpeg' : kind === 'video' ? 'video/mp4' : 'application/octet-stream')
  const sizeBytes = readNumber(item, 'sizeBytes') ?? readNumber(item, 'size')
  const providerFileId = readString(item, 'providerFileId') || readString(item, 'file_id')
  const downloadUrl = readString(item, 'downloadUrl') || readString(item, 'download_url')
  const dataBase64 = readString(item, 'dataBase64') || readString(item, 'data_base64')
  const providerMetadata = isRecord(item.providerMetadata)
    ? Object.fromEntries(Object.entries(item.providerMetadata).filter(([, value]) => typeof value === 'string'))
    : null
  return {
    id,
    kind,
    filename,
    mimeType,
    ...(sizeBytes !== null ? { sizeBytes } : {}),
    ...(providerFileId ? { providerFileId } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(dataBase64 ? { dataBase64 } : {}),
    ...(providerMetadata && Object.keys(providerMetadata).length > 0 ? { providerMetadata } : {}),
  }
}

function readWeixinText(message) {
  const text = readString(message, 'text') || readString(message, 'content') || readString(message, 'message')
  if (text) return text
  const inner = isRecord(message.msg) ? message.msg : isRecord(message.message) ? message.message : null
  const itemList = Array.isArray(message.item_list) ? message.item_list : Array.isArray(inner?.item_list) ? inner.item_list : []
  return itemList.map(readWeixinTextItem).filter(Boolean).join('\n') || readString(inner, 'text') || readString(inner, 'content')
}

function readWeixinAttachments(message) {
  const inner = isRecord(message.msg) ? message.msg : isRecord(message.message) ? message.message : null
  const itemList = Array.isArray(message.item_list) ? message.item_list : Array.isArray(inner?.item_list) ? inner.item_list : []
  const directAttachments = Array.isArray(message.attachments)
    ? message.attachments
    : Array.isArray(inner?.attachments) ? inner.attachments : []
  return [
    ...itemList.map((item, index) => readWeixinAttachmentItem(item, index)).filter(Boolean),
    ...directAttachments.map((item, index) => readWeixinDirectAttachment(item, index)).filter(Boolean),
  ]
}

function readWeixinUserId(message) {
  const from = isRecord(message.from) ? message.from : null
  const sender = isRecord(message.sender) ? message.sender : null
  return (
    readString(message, 'from_user_id') ||
    readString(message, 'from') ||
    readString(message, 'from_user') ||
    readString(message, 'fromUser') ||
    readString(message, 'user') ||
    readString(message, 'user_id') ||
    readString(message, 'userId') ||
    readString(from, 'id') ||
    readString(from, 'wxid') ||
    readString(sender, 'id') ||
    readString(sender, 'wxid')
  )
}

function readWeixinChatId(message) {
  return readString(message, 'room') ||
    readString(message, 'room_id') ||
    readString(message, 'roomId') ||
    readString(message, 'chat') ||
    readString(message, 'chat_id') ||
    readString(message, 'chatId') ||
    undefined
}

function readWeixinDisplayName(message) {
  const from = isRecord(message.from) ? message.from : null
  const sender = isRecord(message.sender) ? message.sender : null
  const inner = isRecord(message.msg) ? message.msg : isRecord(message.message) ? message.message : null
  return readString(message, 'name') ||
    readString(message, 'displayName') ||
    readString(message, 'nickname') ||
    readString(from, 'name') ||
    readString(from, 'nickname') ||
    readString(sender, 'name') ||
    readString(sender, 'nickname') ||
    readString(inner, 'sender_name') ||
    undefined
}

function readWeixinMessageId(message) {
  const inner = isRecord(message.msg) ? message.msg : isRecord(message.message) ? message.message : null
  const messageId =
    readString(message, 'id') ||
    readString(message, 'msgid') ||
    readString(message, 'msgId') ||
    readNumberOrString(message, 'message_id') ||
    readString(inner, 'id') ||
    readString(inner, 'msgid') ||
    readString(inner, 'msgId') ||
    readNumberOrString(inner, 'message_id')
  if (messageId) return messageId
  const numericId =
    readNumber(message, 'id') ??
    readNumber(message, 'msgid') ??
    readNumber(message, 'msgId') ??
    readNumber(inner, 'id') ??
    readNumber(inner, 'msgid') ??
    readNumber(inner, 'msgId')
  return numericId === null ? undefined : String(numericId)
}

function readWeixinContextToken(message) {
  const inner = isRecord(message.msg) ? message.msg : isRecord(message.message) ? message.message : null
  return (
    readString(message, 'context_token') ||
    readString(message, 'contextToken') ||
    readString(message, 'context') ||
    readString(inner, 'context_token') ||
    undefined
  )
}

function readWeixinTimestamp(message, now = Date.now()) {
  const raw =
    readNumber(message, 'create_time') ??
    readNumber(message, 'createTime') ??
    readNumber(message, 'timestamp') ??
    readNumber(message, 'time') ??
    readNumber(message, 'msg_time') ??
    readNumber(message, 'msgTime')
  if (raw === null) return now
  return raw < 1e12 ? raw * 1000 : raw
}

function readWeixinMessages(payload) {
  const container = isRecord(unwrapData(payload)) ? unwrapData(payload) : {}
  const rawMessages = container.msgs ?? container.messages ?? container.updates ?? container.items ?? container.list
  if (Array.isArray(rawMessages)) return rawMessages.filter(isRecord)
  if (isRecord(rawMessages)) return [rawMessages]
  return []
}

function readNextBuf(payload) {
  const container = isRecord(unwrapData(payload)) ? unwrapData(payload) : {}
  return (
    readString(container, 'get_updates_buf') ||
    readString(container, 'buf') ||
    readString(container, 'next_buf') ||
    readString(container, 'nextBuf') ||
    readString(container, 'getUpdatesBuf') ||
    readString(container, 'syncKey') ||
    undefined
  )
}

/**
 * Turn one raw iLink message into the adapter's normalized inbound shape.
 * Group messages (those with a room/chat id) are returned with `isGroup: true` so the
 * private-only adapter can drop them before minting a Satori session.
 */
export function buildInboundMessage(botId, rawMessage, now = Date.now()) {
  if (!isRecord(rawMessage)) return null
  if (readNumber(rawMessage, 'message_type') === WEIXIN_MESSAGE_TYPE_BOT) return null
  const text = readWeixinText(rawMessage).trim()
  const attachments = readWeixinAttachments(rawMessage)
  const userId = readWeixinUserId(rawMessage).trim()
  if ((!text && attachments.length === 0) || !userId) return null
  const chatId = readWeixinChatId(rawMessage)
  const id = readWeixinMessageId(rawMessage)
    || `wx-${createHash('sha256').update(JSON.stringify(rawMessage)).digest('hex').slice(0, 16)}`
  return {
    botId,
    id,
    text,
    attachments,
    userId,
    chatId: chatId || undefined,
    displayName: readWeixinDisplayName(rawMessage),
    contextToken: readWeixinContextToken(rawMessage),
    timestamp: readWeixinTimestamp(rawMessage, now),
    isGroup: Boolean(chatId),
    raw: rawMessage,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Authenticated client

export function clientIdFor(idempotencyKey, index = 0) {
  if (idempotencyKey === undefined || idempotencyKey === null) return `zcode-weixin-${randomUUID()}`
  const hex = createHash('sha256').update(`${idempotencyKey}\u0000${index}`).digest('hex')
  // Shape the digest as a UUID-like token (iLink accepts the UUID-shaped client_id ZCode sends).
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  return `zcode-weixin-${uuid}`
}

export class WeixinIlinkClient {
  /**
   * @param {object} options
   * @param {Function} options.http dsh `ctx.http`.
   * @param {string} options.token bot_token returned by QR registration.
   * @param {string} [options.appId] iLink bot id used as from_user_id.
   * @param {string} [options.baseUrl]
   * @param {number} [options.pollTimeoutMs] server long-poll window.
   */
  constructor(options) {
    this.http = options.http
    this.token = options.token
    this.appId = options.appId ?? ''
    this.baseUrl = String(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/u, '')
    this.pollTimeoutMs = options.pollTimeoutMs ?? GET_UPDATES_TIMEOUT_MS
    this.sendTimeoutMs = options.sendTimeoutMs ?? SEND_TIMEOUT_MS
  }

  async request(path, body, options = {}) {
    const token = this.token
    if (!token || !String(token).trim()) {
      throw new IlinkError('Weixin iLink bot token is missing. Scan the Weixin login QR code first.', { published: 'no' })
    }
    return await requestJson(this.http, `${this.baseUrl}${API_PREFIX}${path}`, {
      method: 'POST',
      body: appendBaseInfo(body ?? {}),
      headers: buildHeaders(String(token).trim()),
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.sendTimeoutMs,
    })
  }

  async getConfig({ signal, timeoutMs } = {}) {
    return await this.request('/getconfig', {}, { signal, timeoutMs })
  }

  async getUpdates({ buf, signal } = {}) {
    const payload = await this.request(
      '/getupdates',
      { get_updates_buf: buf ?? '' },
      { signal, timeoutMs: this.pollTimeoutMs + 15_000 },
    )
    const rawMessages = readWeixinMessages(payload)
    const now = Date.now()
    const messages = rawMessages
      .map(message => buildInboundMessage(this.appId, message, now))
      .filter(Boolean)
    return {
      rawMessages,
      messages,
      buf: readNextBuf(payload) ?? buf,
    }
  }

  async sendMessage({ toUserId, text, contextToken, clientId, signal } = {}) {
    const payload = await this.request('/sendmessage', {
      msg: {
        from_user_id: this.appId || '',
        to_user_id: toUserId,
        client_id: clientId || clientIdFor(undefined),
        message_type: WEIXIN_MESSAGE_TYPE_BOT,
        message_state: WEIXIN_MESSAGE_STATE_FINISH,
        ...(contextToken ? { context_token: contextToken } : {}),
        item_list: [{
          type: 1,
          text_item: { text: buildWeixinText(text) },
        }],
      },
    }, { signal, timeoutMs: this.sendTimeoutMs })
    const data = mergeData(payload)
    const messageId = readString(data, 'msg_id') || readString(data, 'message_id') || readNumberOrString(data, 'msgid') || undefined
    return { payload, messageId }
  }

  /**
   * Upload one image buffer to the Weixin CDN.
   *
   * Flow (matches the official openclaw-weixin client): getuploadurl -> AES-128-ECB encrypt ->
   * POST to the CDN upload URL -> read `x-encrypted-param` for the download reference.
   * @param {object} options
   * @param {Uint8Array|Buffer} options.bytes plaintext image bytes.
   * @param {string} options.toUserId receiver used to scope the upload URL.
   * @param {AbortSignal} [options.signal]
   */
  async uploadImage({ bytes, toUserId, signal } = {}) {
    const plaintext = Buffer.from(bytes ?? [])
    if (plaintext.length === 0) {
      throw new IlinkError('Weixin image upload buffer is empty.', { published: 'no' })
    }
    const rawsize = plaintext.length
    const rawfilemd5 = createHash('md5').update(plaintext).digest('hex')
    const filesize = Math.ceil((rawsize + 1) / 16) * 16
    const filekey = randomBytes(16).toString('hex')
    const aeskey = randomBytes(16)
    const payload = await this.request('/getuploadurl', {
      filekey,
      media_type: 1,
      to_user_id: toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskey.toString('hex'),
    }, { signal, timeoutMs: this.sendTimeoutMs })
    const data = mergeData(payload)
    const uploadFullUrl = readString(data, 'upload_full_url').trim()
    const uploadParam = readString(data, 'upload_param').trim()
    if (!uploadFullUrl && !uploadParam) {
      throw new IlinkError('Weixin upload URL response is missing upload_param/upload_full_url.', { published: 'no' })
    }
    const cdnUrl = uploadFullUrl
      || `${WEIXIN_CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
    const cipher = createCipheriv(WEIXIN_CDN_AES_ALGORITHM, aeskey, null)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    let response
    try {
      response = await this.http(cdnUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        data: ciphertext,
        signal,
        timeout: 60_000,
      })
    } catch (error) {
      throw new IlinkError(`Weixin CDN upload failed: ${error?.message ?? String(error)}`, {
        retryable: true, published: 'no', cause: error,
      })
    }
    if (!response.ok) {
      const detail = response.headers?.get?.('x-error-message') || `HTTP ${response.status}`
      throw new IlinkError(`Weixin CDN upload failed: ${detail}`, {
        status: response.status, retryable: response.status >= 500, published: 'no',
      })
    }
    const downloadParam = response.headers?.get?.('x-encrypted-param') || ''
    if (!downloadParam) {
      throw new IlinkError('Weixin CDN upload response is missing x-encrypted-param.', { published: 'no' })
    }
    return {
      filekey,
      downloadParam,
      aeskeyHex: aeskey.toString('hex'),
      fileSize: rawsize,
      fileSizeCiphertext: filesize,
    }
  }

  /**
   * Send one image message using a previously uploaded CDN reference.
   * @param {object} options
   * @param {string} options.toUserId
   * @param {{ downloadParam: string, aeskeyHex: string, fileSizeCiphertext: number }} options.upload
   * @param {string} [options.contextToken]
   * @param {string} [options.clientId]
   * @param {AbortSignal} [options.signal]
   */
  async sendImage({ toUserId, upload, contextToken, clientId, signal } = {}) {
    if (!upload || !upload.downloadParam || !upload.aeskeyHex || !upload.fileSizeCiphertext) {
      throw new IlinkError('Weixin image upload metadata is incomplete.', { published: 'no' })
    }
    const payload = await this.request('/sendmessage', {
      msg: {
        from_user_id: this.appId || '',
        to_user_id: toUserId,
        client_id: clientId || clientIdFor(undefined),
        message_type: WEIXIN_MESSAGE_TYPE_BOT,
        message_state: WEIXIN_MESSAGE_STATE_FINISH,
        ...(contextToken ? { context_token: contextToken } : {}),
        item_list: [{
          type: 2,
          image_item: {
            media: {
              encrypt_query_param: upload.downloadParam,
              aes_key: Buffer.from(upload.aeskeyHex, 'ascii').toString('base64'),
              encrypt_type: 1,
            },
            aeskey: upload.aeskeyHex,
            mid_size: upload.fileSizeCiphertext,
          },
        }],
      },
    }, { signal, timeoutMs: this.sendTimeoutMs })
    const data = mergeData(payload)
    const messageId = readString(data, 'msg_id') || readString(data, 'message_id') || readNumberOrString(data, 'msgid') || undefined
    return { payload, messageId }
  }

  async sendTyping({ toUserId, contextToken, signal } = {}) {
    const config = mergeData(await this.request('/getconfig', {
      ilink_user_id: toUserId,
      ...(contextToken ? { context_token: contextToken } : {}),
    }, { signal, timeoutMs: this.sendTimeoutMs }))
    const ticket = readString(config, 'typing_ticket')
    if (!ticket) return false
    await this.request('/sendtyping', {
      ilink_user_id: toUserId,
      typing_ticket: ticket,
      status: 1,
    }, { signal, timeoutMs: this.sendTimeoutMs })
    return true
  }

  async downloadAttachment(attachment, signal) {
    if (!isRecord(attachment)) return null
    const aesKey = attachment.providerMetadata?.weixinAesKey
    if (attachment.dataBase64) {
      const bytes = new Uint8Array(Buffer.from(attachment.dataBase64, 'base64'))
      return aesKey ? decryptWeixinCdnMedia(bytes, aesKey) : Buffer.from(bytes)
    }
    if (!attachment.downloadUrl) return null
    let response
    try {
      response = await this.http(attachment.downloadUrl, {
        method: 'GET',
        signal,
        timeout: 60_000,
      })
    } catch (error) {
      throw new IlinkError(`Weixin attachment download failed: ${error?.message ?? String(error)}`, {
        retryable: true, published: 'no', cause: error,
      })
    }
    if (!response.ok) {
      throw new IlinkError(`Weixin attachment download failed: HTTP ${response.status}`, {
        status: response.status, retryable: response.status >= 500, published: 'no',
      })
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    return aesKey ? decryptWeixinCdnMedia(bytes, aesKey) : Buffer.from(bytes)
  }
}
