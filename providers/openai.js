/**
 * OpenAI-compatible provider: `POST {baseUrl}/audio/speech`.
 *
 * One interface covers a lot of ground — OpenAI itself, Azure's OpenAI-compatible
 * endpoints, and the many self-hosted servers that copy this route (Kokoro,
 * GPT-SoVITS API, SiliconFlow, 智谱, 火山方舟 compatible mode, LocalAI…). Point
 * `baseUrl` at the server and `model` at whatever it calls the speech model.
 */
import fs from 'node:fs'
import { configPath, contentTypeFor, normalizeVoiceList, readConfig } from './config.js'

const FALLBACK_VOICES = [
  { id: 'nova', label: 'nova', hint: '女声' },
  { id: 'shimmer', label: 'shimmer', hint: '女声' },
  { id: 'alloy', label: 'alloy', hint: '中性' },
  { id: 'echo', label: 'echo', hint: '男声' },
  { id: 'onyx', label: 'onyx', hint: '男声' },
]

const FORMATS = ['mp3', 'wav', 'opus', 'aac', 'flac']

/**
 * @returns {{ baseUrl: string, apiKey: string, model: string, format: string, voices: any[], headers: Record<string, string> }}
 */
export function openaiSettings() {
  const config = readConfig()
  const section = config && typeof config.openai === 'object' && config.openai ? config.openai : {}
  const baseUrl = String(
    process.env.DSH_READALOUD_TTS_BASE_URL || section.baseUrl || 'https://api.openai.com/v1',
  ).replace(/\/+$/, '')
  const apiKey = String(process.env.DSH_READALOUD_TTS_API_KEY || section.apiKey || '')
  const model = String(process.env.DSH_READALOUD_TTS_MODEL || section.model || 'tts-1')
  const wanted = String(process.env.DSH_READALOUD_TTS_FORMAT || section.format || 'mp3').toLowerCase()
  const format = FORMATS.includes(wanted) ? wanted : 'mp3'
  const voices = normalizeVoiceList(section.voices, FALLBACK_VOICES)
  const extra = section.headers && typeof section.headers === 'object' ? section.headers : {}
  const headers = { 'content-type': 'application/json' }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string') headers[key] = value
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return { baseUrl, apiKey, model, format, voices, headers }
}

function probeOnce() {
  const settings = openaiSettings()
  if (!settings.apiKey && !process.env.DSH_READALOUD_TTS_BASE_URL) {
    const config = readConfig()
    if (!(config && config.openai)) {
      return Promise.resolve({
        ok: false,
        reason: '还没有配置',
        detail: `在 ${configPath()} 里填 openai.baseUrl / apiKey，或设置 DSH_READALOUD_TTS_API_KEY`,
      })
    }
  }
  return Promise.resolve({ ok: true, detail: `${settings.model} @ ${settings.baseUrl}` })
}

export function createOpenAiProvider() {
  return {
    id: 'openai',
    label: 'OpenAI 兼容接口',
    hint: '可接 OpenAI / 自建 Kokoro / GPT-SoVITS / 硅基流动 等',
    get ext() {
      return openaiSettings().format
    },
    get contentType() {
      return contentTypeFor(openaiSettings().format)
    },
    get defaultVoice() {
      return openaiSettings().voices[0].id
    },
    voices: async () => [{ id: 'auto', label: '自动', hint: '用配置里的第一个音色' }].concat(openaiSettings().voices),
    probe: probeOnce,
    /**
     * @param {string} _text
     * @param {string} requested
     * @returns {string} the configured voice.
     */
    resolveVoice(_text, requested) {
      const settings = openaiSettings()
      if (requested && requested !== 'auto' && requested !== '') return requested
      return settings.voices[0].id
    },
    /**
     * @param {{ text: string, voice: string }} input
     * @param {string} out
     */
    async synthesize(input, out) {
      const settings = openaiSettings()
      const response = await fetch(`${settings.baseUrl}/audio/speech`, {
        method: 'POST',
        headers: settings.headers,
        body: JSON.stringify({
          model: settings.model,
          input: input.text,
          voice: input.voice,
          response_format: settings.format,
        }),
      })
      if (!response.ok) {
        let detail = ''
        try {
          detail = await response.text()
        } catch {}
        throw new Error(`TTS 接口返回 ${response.status}${detail ? `：${detail.slice(0, 160)}` : ''}`)
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      if (!buffer.length) throw new Error('TTS 接口返回了空音频')
      fs.writeFileSync(out, buffer)
    },
    wantsWarm: false,
    dispose() {},
  }
}