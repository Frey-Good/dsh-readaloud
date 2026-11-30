/**
 * macOS provider: the system `say` command and the voices shipped with macOS.
 *
 * Completely offline, no key, no quota — the voice quality is Apple's (Tingting /
 * Meijia / Sinji for Chinese, Samantha / Alex for English, plus every voice the
 * user installed in System Settings). Audio is written as 16-bit PCM WAV, which
 * every browser plays without a decoder.
 */
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

/** Chinese-first preference order for `auto`, then English. */
const ZH_PREFERRED = ['Tingting', 'Meijia', 'Sinji', 'Yu-shu', 'Li-mu', 'Shelley']
const EN_PREFERRED = ['Samantha', 'Ava', 'Alex', 'Eddy', 'Reed']

const FALLBACK_VOICES = [
  { name: 'Tingting', locale: 'zh_CN' },
  { name: 'Meijia', locale: 'zh_TW' },
  { name: 'Sinji', locale: 'zh_HK' },
  { name: 'Samantha', locale: 'en_US' },
  { name: 'Alex', locale: 'en_US' },
]

/** @type {{ name: string, locale: string }[]|null} */
let cachedVoices = null
/** @type {Promise<{ ok: boolean, reason?: string, detail?: string }>|null} */
let probeResult = null

/**
 * @param {string[]} args
 * @param {string} [input]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function runSay(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('say', args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => reject(new Error(`调用 say 失败：${error.message}`)))
    child.on('exit', (code) => {
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(stderr.trim() || `say 退出码 ${code}`))
    })
    if (input !== undefined && child.stdin) {
      child.stdin.end(input, 'utf8')
    }
  })
}

/**
 * Parse `say -v '?'` output: `Tingting              zh_CN    # 你好，我叫Tingting。`
 * @param {string} stdout
 * @returns {{ name: string, locale: string }[]}
 */
function parseVoices(stdout) {
  const voices = []
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(.+?)\s{2,}([a-z]{2,3}_[A-Za-z]{2,4})\s+#/.exec(line)
    if (!match) continue
    voices.push({ name: match[1].trim(), locale: match[2] })
  }
  return voices
}

async function listVoices() {
  if (cachedVoices) return cachedVoices
  try {
    const { stdout } = await runSay(['-v', '?'])
    const parsed = parseVoices(stdout)
    cachedVoices = parsed.length ? parsed : FALLBACK_VOICES
  } catch {
    cachedVoices = FALLBACK_VOICES
  }
  return cachedVoices
}

function probeOnce() {
  if (probeResult) return probeResult
  probeResult = (async () => {
    if (process.platform !== 'darwin') {
      return { ok: false, reason: '只在 macOS 上可用', detail: '这台机器是 ' + process.platform }
    }
    try {
      const voices = await listVoices()
      if (!voices.length) return { ok: false, reason: 'macOS 上找不到任何语音' }
      return { ok: true, detail: `${voices.length} 个系统语音` }
    } catch (error) {
      return { ok: false, reason: '找不到 say 命令', detail: String(error && error.message) }
    }
  })()
  return probeResult
}

/**
 * @param {string} text
 * @param {string} requested
 * @returns {string} a voice name installed on this Mac.
 */
function pickVoice(text, requested) {
  const voices = cachedVoices || FALLBACK_VOICES
  const has = (name) => voices.some((voice) => voice.name.toLowerCase() === name.toLowerCase())
  if (requested && requested !== 'auto' && requested !== '' && has(requested)) return requested
  const chinese = /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text)
  const preferred = chinese ? ZH_PREFERRED : EN_PREFERRED
  for (const name of preferred) {
    if (has(name)) return voices.find((voice) => voice.name.toLowerCase() === name.toLowerCase()).name
  }
  const wanted = chinese ? /^zh/i : /^en/i
  const fallback = voices.find((voice) => wanted.test(voice.locale)) || voices[0]
  return fallback ? fallback.name : chinese ? 'Tingting' : 'Samantha'
}

export function createMacSayProvider() {
  return {
    id: 'macos-say',
    label: 'macOS 系统语音（离线）',
    hint: '免费、离线；用系统自带的 say 与语音包',
    ext: 'wav',
    contentType: 'audio/wav',
    defaultVoice: 'Tingting',
    voices: async () => {
      const voices = await listVoices()
      return [{ id: 'auto', label: '自动', hint: '中文用系统中文语音，英文用英文语音' }].concat(
        voices.map((voice) => ({
          id: voice.name,
          label: voice.name,
          hint: voice.locale.replace('_', '-'),
        })),
      )
    },
    probe: probeOnce,
    resolveVoice: pickVoice,
    /**
     * @param {{ text: string, voice: string }} input
     * @param {string} out
     */
    async synthesize(input, out) {
      await listVoices()
      const voice = pickVoice(input.text, input.voice)
      const args = [
        '-v',
        voice,
        '-r',
        '180',
        '-o',
        out,
        '--file-format=WAVE',
        '--data-format=LEI16@22050',
      ]
      // The text goes through stdin: no shell quoting, no length limit on argv.
      await runSay(args, input.text)
    },
    wantsWarm: false,
    dispose() {},
  }
}

/** @returns {string} a usable temp path for a `say` preview, used by tests. */
export function tempSayPath() {
  return path.join(os.tmpdir(), `dsh-readaloud-say-${process.pid}.wav`)
}