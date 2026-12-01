/**
 * Optional configuration for the providers that need a key or a server address.
 *
 * Read from environment variables first, then from `~/.dsh/readaloud.json`:
 *
 *     {
 *       "openai": { "baseUrl": "https://api.example.com/v1", "apiKey": "sk-...",
 *                   "model": "tts-1", "voices": [{ "id": "nova", "label": "Nova" }] },
 *       "sherpa": { "modelDir": "C:/models/kokoro" }
 *     }
 *
 * Nothing here is required: the built-in providers work without it.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CONFIG_PATH = path.join(os.homedir(), '.dsh', 'readaloud.json')

/** @type {{ value: any, at: number }|null} */
let cache = null
const CACHE_MS = 5000

/** Forget the cached file so the next read sees an edit made a moment ago. */
export function resetConfigCache() {
  cache = null
}

/**
 * @returns {any} the parsed config object, or an empty object when there is none.
 */
export function readConfig() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value
  let value = {}
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') value = parsed
  } catch {}
  cache = { value, at: Date.now() }
  return value
}

/** @returns {string} the config file path, for error messages. */
export function configPath() {
  return CONFIG_PATH
}

/**
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {string[]} a non-empty list of voices, or the fallback.
 */
export function normalizeVoiceList(raw, fallback) {
  if (!Array.isArray(raw)) return fallback
  const voices = raw
    .map((entry) => {
      if (typeof entry === 'string') return { id: entry, label: entry, hint: '' }
      if (entry && typeof entry === 'object' && typeof entry.id === 'string') {
        return {
          id: entry.id,
          label: typeof entry.label === 'string' ? entry.label : entry.id,
          hint: typeof entry.hint === 'string' ? entry.hint : '',
        }
      }
      return null
    })
    .filter(Boolean)
  return voices.length ? voices : fallback
}

/**
 * 调用 Python 的命令。只有 sherpa 这类「你自己装的本地引擎」用得到；
 * 默认的微软在线音色是纯 Node 实现，不需要 Python。
 * @returns {string}
 */
export const pythonCommand = process.env.DSH_READALOUD_PYTHON || 'python'

/**
 * Map a file extension to the MIME type browsers accept.
 * @param {string} ext
 * @returns {string}
 */
export function contentTypeFor(ext) {
  const map = {
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    flac: 'audio/flac',
    webm: 'audio/webm',
  }
  return map[String(ext).toLowerCase()] || 'audio/mpeg'
}
