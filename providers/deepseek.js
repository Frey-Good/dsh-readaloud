/**
 * DeepSeek's own TTS: the official `POST /v1/tools/tts` endpoint.
 *
 * Unlike every other provider this one is metered — the account that owns the
 * key pays per character — so it is opt-in and never the 'auto' first choice.
 *
 * Auth: `DEEPSEEK_API_KEY` in the environment, else the same field in
 * `~/.dsh/.credentials.yaml`.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE_URL = 'https://api.deepseek.com'
/** The endpoint caps a single request; stay under it and split the rest. */
const MAX_CHARS = 1800

const VOICES = [
  { id: 'stella', label: 'stella · 女声（默认）', hint: 'DeepSeek 官方音色，按字符计费' },
  { id: 'tide', label: 'tide · 男声', hint: 'DeepSeek 官方音色，按字符计费' },
]

/**
 * @returns {string} the API key, or '' when the file has none.
 */
function readApiKey() {
  const fromEnv = process.env.DEEPSEEK_API_KEY
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  for (const file of [path.join(os.homedir(), '.dsh', '.credentials.yaml'), path.join(os.homedir(), '.dsh', 'credentials.yaml')]) {
    try {
      const match = fs.readFileSync(file, 'utf8').match(/^\s*DEEPSEEK_API_KEY:\s*(\S+)\s*$/m)
      if (match) return match[1].replace(/^["']|["']$/g, '')
    } catch {}
  }
  return ''
}

/** Their streamed WAVs carry placeholder sizes; players need the real ones. */
function fixWav(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return buf
  buf.writeUInt32LE(buf.length - 8, 4)
  let off = 12
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    if (id === 'data') {
      buf.writeUInt32LE(buf.length - (off + 8), off + 4)
      break
    }
    const next = off + 8 + size + (size % 2)
    if (!Number.isFinite(next) || next <= off || next > buf.length) break
    off = next
  }
  return buf
}

/**
 * @param {Buffer} buf - one complete WAV
 * @returns {{ header: Buffer, payload: Buffer }}
 */
function splitWav(buf) {
  let off = 12
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    if (id === 'data') return { header: buf.slice(0, off + 8), payload: buf.slice(off + 8) }
    const next = off + 8 + size + (size % 2)
    if (!Number.isFinite(next) || next <= off || next > buf.length) break
    off = next
  }
  return { header: buf, payload: Buffer.alloc(0) }
}

/**
 * Split on sentence boundaries so each request stays under the cap.
 * @param {string} text
 * @returns {string[]}
 */
function splitText(text) {
  const clean = String(text || '').trim()
  if (clean.length <= MAX_CHARS) return clean ? [clean] : []
  const sentences = clean.match(/[^。！？!?\n]+[。！？!?]?/g) || [clean]
  const chunks = []
  let current = ''
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > MAX_CHARS) {
      chunks.push(current)
      current = ''
    }
    if (sentence.length > MAX_CHARS) {
      for (let i = 0; i < sentence.length; i += MAX_CHARS) {
        const piece = sentence.slice(i, i + MAX_CHARS)
        if (piece.length === MAX_CHARS) chunks.push(piece)
        else current += piece
      }
      continue
    }
    current += sentence
  }
  if (current.trim()) chunks.push(current)
  return chunks
}

/**
 * @param {string} text
 * @param {string} voice
 * @returns {Promise<Buffer>} a complete WAV
 */
async function speakOnce(text, voice, apiKey) {
  const response = await fetch(`${BASE_URL}/v1/tools/tts`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ text, voice_id: voice, format: 'wav' }),
    signal: AbortSignal.timeout(120000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`DeepSeek TTS ${response.status}${detail ? `：${detail.slice(0, 160)}` : ''}`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length < 2000) throw new Error('DeepSeek TTS 返回的音频太短')
  return fixWav(buffer)
}

/** @returns {any} */
export function createDeepSeekProvider() {
  return {
    id: 'deepseek',
    label: 'DeepSeek 官方 TTS · 在线',
    hint: 'stella / tide，按字符计费（限时约 1.5 元/万字符）',
    ext: 'wav',
    contentType: 'audio/wav',
    defaultVoice: 'stella',
    metered: true,

    async probe() {
      const key = readApiKey()
      if (!key) {
        return { ok: false, reason: '没有 DEEPSEEK_API_KEY', detail: '在 ~/.dsh/.credentials.yaml 里加一行 DEEPSEEK_API_KEY: sk-…' }
      }
      return { ok: true, detail: '已读到 key' }
    },

    async voices() {
      return VOICES.map((voice) => ({ ...voice }))
    },

    /** Voice ids are fixed, so anything unknown falls back to the default. */
    resolveVoice(text, requested) {
      const wanted = String(requested || '')
      return VOICES.some((voice) => voice.id === wanted) ? wanted : 'stella'
    },

    /**
     * @param {{ text: string, voice: string }} request
     * @param {string} outPath
     */
    async synthesize(request, outPath) {
      const apiKey = readApiKey()
      if (!apiKey) throw new Error('没有 DEEPSEEK_API_KEY（~/.dsh/.credentials.yaml 或环境变量）')
      const wanted = String(request.voice || '')
      const voice = VOICES.some((item) => item.id === wanted) ? wanted : 'stella'
      const chunks = splitText(request.text)
      if (!chunks.length) throw new Error('没有可朗读的文字')
      const parts = []
      for (const chunk of chunks) {
        parts.push(splitWav(await speakOnce(chunk, voice, apiKey)))
      }
      if (parts.length === 1) {
        fs.writeFileSync(outPath, Buffer.concat([parts[0].header, parts[0].payload]))
        return { ms: 0 }
      }
      const header = Buffer.from(parts[0].header)
      const payloads = parts.map((part) => part.payload)
      const total = payloads.reduce((sum, payload) => sum + payload.length, 0)
      // Rewrite RIFF/data sizes for the joined file.
      header.writeUInt32LE(4 + header.length - 8 + total, 4)
      header.writeUInt32LE(total, header.length - 4)
      fs.writeFileSync(outPath, Buffer.concat([header, ...payloads]))
      return { ms: 0 }
    },

    /**
     * Rough price for the settings panel: 1.5 CNY per 10k characters.
     * @param {string} text
     * @returns {number}
     */
    estimateCny(text) {
      return (String(text || '').length / 10000) * 1.5
    },
  }
}
