/**
 * Edge 在线神经音色（浏览器自带「朗读」用的那套），现在是纯 Node 实现：
 * 直连微软的朗读 WebSocket，不再需要 Python、pip 或 edge-tts。
 *
 * 免费、不需要 key，但要联网；接口是非官方的，微软随时可能改，所以它只是
 * 这里的引擎之一，而不是插件的硬依赖。签名（Sec-MS-GEC v2）见 edge-token.js，
 * 最小 WebSocket 客户端见 edge-ws.js——两者都是零依赖。
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { connectWebSocket } from './edge-ws.js'
import { generateSecMsGec, TRUSTED_CLIENT_TOKEN } from './edge-token.js'

const BASE_PATH = '/consumer/speech/synthesize/readaloud/edge/v1'
const VOICES_PATH = '/consumer/speech/synthesize/readaloud/voices/list'
const HOST = 'speech.platform.bing.com'
const SEC_MS_GEC_VERSION = '2-143.0.3650.75'
const CHROMIUM_MAJOR = '143'
const ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold'
const USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR}.0.0.0`
const MAX_CHUNK_BYTES = 4096
const TURN_TIMEOUT_MS = 60000
const IDLE_KEEP_MS = 45000

export const EDGE_DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural'

const VOICES = [
  { id: 'auto', label: '自动', hint: '中文用晓晓，英文用 Ava' },
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓', hint: '中文 · 温柔女声' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊', hint: '中文 · 甜美女声' },
  { id: 'zh-CN-YunxiNeural', label: '云希', hint: '中文 · 清朗男声' },
  { id: 'zh-CN-YunjianNeural', label: '云健', hint: '中文 · 磁性男声' },
  { id: 'zh-CN-YunyangNeural', label: '云扬', hint: '中文 · 播报男声' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北', hint: '东北话 · 女声' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', label: '晓妮', hint: '陕西话 · 女声' },
  { id: 'zh-HK-HiuGaaiNeural', label: '曉佳', hint: '粤语 · 女声' },
  { id: 'zh-TW-HsiaoChenNeural', label: '曉臻', hint: '台湾国语 · 女声' },
  { id: 'en-US-AvaMultilingualNeural', label: 'Ava', hint: '英文 · 女声（多语种）' },
  { id: 'en-US-AndrewMultilingualNeural', label: 'Andrew', hint: '英文 · 男声（多语种）' },
  { id: 'ja-JP-NanamiNeural', label: '七海', hint: '日语 · 女声' },
]

/** 本机时钟与服务器的时间差（秒）；403 时用响应头里的 Date 修正。 */
let clockSkew = 0

/** 服务端不接受的控制字符，换成空格。 */
function removeIncompatibleCharacters(text) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
}

/** 转义成 SSML 文本内容。 */
function escapeXml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * 按字节上限切分（优先在换行/空格处断，且不切断多字节字符与 XML 实体）。
 * @param {Buffer} text
 * @param {number} limit
 * @returns {Buffer[]}
 */
function splitByBytes(text, limit) {
  const chunks = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(0x0a, limit)
    if (cut < 0) cut = rest.lastIndexOf(0x20, limit)
    if (cut < 0) {
      cut = limit
      while (cut > 0 && (rest[cut] & 0xc0) === 0x80) cut--
    }
    const amp = rest.lastIndexOf(0x26, cut)
    if (amp >= 0 && rest.indexOf(0x3b, amp) >= cut) cut = amp
    if (cut <= 0) cut = limit
    chunks.push(rest.subarray(0, cut).toString('utf8').trim())
    rest = rest.subarray(cut)
    // 跳过分隔用的空白，避免每段都以空格开头
    while (rest.length && (rest[0] === 0x20 || rest[0] === 0x0a || rest[0] === 0x0d)) rest = rest.subarray(1)
  }
  const tail = rest.toString('utf8').trim()
  if (tail) chunks.push(tail)
  return chunks
}

/** @returns {string} 服务端时间字符串（Edge 用的那种 JS Date 风格）。 */
function dateToString() {
  return new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)')
}

function buildUrl() {
  const id = randomUUID().replace(/-/g, '')
  const token = generateSecMsGec(undefined, clockSkew)
  return (
    `wss://${HOST}${BASE_PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
    `&ConnectionId=${id}&Sec-MS-GEC=${token}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
  )
}

/** 一条长连接，可连续念多段，省掉每句一次 TLS 握手。 */
class Connection {
  constructor() {
    this.ws = null
    this.busy = false
    this.lastUsed = 0
    this.openTimer = null
    this.current = null
    this.closed = false
  }

  /** @returns {boolean} 这条连接还能直接用。 */
  get usable() {
    return Boolean(this.ws && this.ws.connected && !this.closed)
  }

  /** @returns {Promise<void>} 等到握手完成。 */
  open() {
    if (this.usable) return Promise.resolve()
    this.close()
    this.closed = false
    const ws = connectWebSocket(buildUrl(), {
      Origin: ORIGIN,
      Pragma: 'no-cache',
      'Cache-Control': 'no-cache',
      'User-Agent': USER_AGENT,
      'Accept-Language': 'en-US,en;q=0.9',
      Cookie: `muid=${randomUUID().replace(/-/g, '').toUpperCase()};`,
    })
    this.ws = ws
    ws.on('message', (frame) => this.onMessage(frame))
    ws.on('error', (error) => this.fail(error))
    ws.on('close', () => this.fail(new Error('与微软语音服务的连接已断开')))
    return new Promise((resolve, reject) => {
      // 每个 ws 对象都是新的，监听器只活到握手结束，不会叠加
      const settle = (fn, value) => {
        clearTimeout(this.openTimer)
        this.openTimer = null
        fn(value)
      }
      this.openTimer = setTimeout(() => {
        this.close()
        settle(reject, new Error('连接微软语音服务超时'))
      }, 20000)
      ws.on('open', () => settle(resolve))
      ws.on('error', (error) => settle(reject, error))
      ws.on('close', () => settle(reject, new Error('握手时连接被断开')))
    })
  }

  /** @param {{ opcode: number, data: Buffer }} frame */
  onMessage(frame) {
    if (frame.opcode === 0x1) {
      const text = frame.data.toString('utf8')
      if (text.includes('Path:turn.end')) this.finish(null)
      return
    }
    if (frame.opcode !== 0x2) return
    const buffer = frame.data
    if (buffer.length < 4) return
    const headerLength = buffer.readUInt16BE(0)
    if (headerLength > buffer.length) return
    const header = buffer.subarray(2, headerLength).toString('utf8')
    // 帧头必须以单独一行 `Path:audio` 结束；`Path:audio.metadata` 之类的帧要跳过，
    // 否则 JSON 字节会被塞进 mp3 里。payload 从 headerLength + 2 开始（末尾还有一个 CRLF），
    // 少算就每帧多带 2 个字节——ffprobe 能忍，浏览器的解复用器直接打不开。
    if (!/(^|\r\n)Path:audio\r\n/.test(header + '\r\n')) return
    if (this.current) this.current.chunks.push(buffer.subarray(headerLength + 2))
  }

  /**
   * @param {Error|null} error
   */
  finish(error) {
    const pending = this.current
    if (!pending) return
    this.current = null
    clearTimeout(pending.timer)
    if (error) pending.reject(error)
    else pending.resolve(Buffer.concat(pending.chunks))
  }

  /** @param {Error} error */
  fail(error) {
    this.closed = true
    if (this.current) this.finish(error)
  }

  /**
   * @param {string} text 已经转义、切好的一段
   * @param {string} voice
   * @returns {Promise<Buffer>} 这段的 mp3
   */
  speak(text, voice) {
    if (!this.usable) return Promise.reject(new Error('连接不可用'))
    this.lastUsed = Date.now()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(new Error('语音合成超时'))
      }, TURN_TIMEOUT_MS)
      this.current = { chunks: [], resolve, reject, timer }
      try {
        this.ws.send(
          `X-Timestamp:${dateToString()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
            '{"context":{"synthesis":{"audio":{"metadataoptions":' +
            '{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},' +
            '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n',
        )
        this.ws.send(
          `X-RequestId:${randomUUID().replace(/-/g, '')}\r\n` +
            'Content-Type:application/ssml+xml\r\n' +
            `X-Timestamp:${dateToString()}Z\r\n` +
            'Path:ssml\r\n\r\n' +
            "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
            `<voice name='${voice}'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>${text}</prosody></voice>` +
            '</speak>',
        )
      } catch (error) {
        this.finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close() {
    this.closed = true
    clearTimeout(this.openTimer)
    try {
      this.ws?.close()
    } catch {}
    this.ws = null
    if (this.current) this.finish(new Error('连接已关闭'))
  }
}

/** 空闲连接池：同一时刻一条连接只念一句。 */
const idle = []

/**
 * @returns {Promise<Connection>}
 */
async function acquire() {
  const now = Date.now()
  while (idle.length) {
    const connection = idle.pop()
    if (connection.usable && now - connection.lastUsed < IDLE_KEEP_MS) {
      try {
        await connection.open()
        return connection
      } catch {
        connection.close()
      }
    } else {
      connection.close()
    }
  }
  const connection = new Connection()
  await connection.open()
  return connection
}

function release(connection) {
  if (!connection || !connection.usable) return
  connection.lastUsed = Date.now()
  idle.push(connection)
  while (idle.length > 2) idle.shift().close()
}

/**
 * 一次合成：切段、逐段念、拼起来。
 * @param {string} text
 * @param {string} voice
 * @returns {Promise<Buffer>}
 */
async function synthesizeMp3(text, voice) {
  const clean = removeIncompatibleCharacters(String(text || '')).trim()
  if (!clean) throw new Error('没有要朗读的内容')
  const pieces = splitByBytes(Buffer.from(escapeXml(clean), 'utf8'), MAX_CHUNK_BYTES)
  const parts = []
  let connection = null
  try {
    connection = await acquire()
    for (const piece of pieces) {
      parts.push(await connection.speak(piece, voice))
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (connection) {
      connection.close()
      connection = null
    }
    // 403 是签名时钟窗口轮换了：修正时钟差后重试一次
    if (/403|Forbidden/i.test(message)) {
      clockSkew += 1
      connection = await acquire()
      parts.length = 0
      for (const piece of pieces) parts.push(await connection.speak(piece, voice))
    } else {
      throw error
    }
  } finally {
    release(connection)
  }
  const audio = Buffer.concat(parts)
  if (!audio.length) throw new Error('微软语音服务没有返回音频')
  return audio
}

/**
 * 轻量探测：能连上服务即可用（真正的合成错误留给那次朗读去报）。
 * 已经有热连接时直接算可用——每句朗读前都会探一次，不能联网就多花 0.6 秒。
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string }>}
 */
let lastProbe = { at: 0, result: null }

function probeOnce() {
  if (idle.some((connection) => connection.usable)) return Promise.resolve({ ok: true, detail: '已连接' })
  if (lastProbe.result && Date.now() - lastProbe.at < 20000) return Promise.resolve(lastProbe.result)
  return new Promise((resolve) => {
    const token = generateSecMsGec(undefined, clockSkew)
    const url =
      `https://${HOST}${VOICES_PATH}?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}` +
      `&Sec-MS-GEC=${token}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
    const started = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    fetch(url, {
      headers: {
        'user-agent': USER_AGENT,
        'accept-language': 'en-US,en;q=0.9',
        cookie: `muid=${randomUUID().replace(/-/g, '').toUpperCase()};`,
      },
      signal: controller.signal,
    })
      .then(async (response) => {
        clearTimeout(timer)
        const result = response.ok
          ? { ok: true, detail: `${Date.now() - started} ms` }
          : { ok: false, reason: '微软语音服务拒绝请求', detail: `HTTP ${response.status}` }
        lastProbe = { at: Date.now(), result }
        resolve(result)
      })
      .catch((error) => {
        clearTimeout(timer)
        const message = error instanceof Error ? error.message : String(error)
        const result = { ok: false, reason: '连不上微软语音服务（需要联网）', detail: message }
        lastProbe = { at: Date.now(), result }
        resolve(result)
      })
  })
}

/**
 * @returns {any} the Edge provider.
 */
export function createEdgeProvider() {
  return {
    id: 'edge',
    label: '微软在线（Edge）',
    hint: '免费、联网；无需安装，装完插件就能用',
    ext: 'mp3',
    contentType: 'audio/mpeg',
    defaultVoice: EDGE_DEFAULT_VOICE,
    voices: () => VOICES,
    probe: probeOnce,
    /**
     * @param {string} text
     * @param {string} requested
     * @returns {string} the voice actually used.
     */
    resolveVoice(text, requested) {
      if (requested && requested !== 'auto' && requested !== '') return requested
      return /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text) ? EDGE_DEFAULT_VOICE : 'en-US-AvaMultilingualNeural'
    },
    /**
     * @param {{ text: string, voice: string }} input
     * @param {string} out
     */
    async synthesize(input, out) {
      const audio = await synthesizeMp3(input.text, input.voice)
      fs.writeFileSync(out, audio)
    },
    get wantsWarm() {
      return true
    },
    warmText: '嗯。',
    get alive() {
      return idle.some((connection) => connection.usable)
    },
    dispose() {
      for (const connection of idle.splice(0)) connection.close()
    },
  }
}