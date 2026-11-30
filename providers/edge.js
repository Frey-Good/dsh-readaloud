/**
 * Edge read-aloud provider: Microsoft's online neural voices, the ones the
 * browser's own "Read aloud" uses, driven through the `edge-tts` Python package.
 *
 * Free (no key, no billing) but online and unofficial: the endpoint is the same
 * signed websocket Edge uses, so it can rate-limit (403) and Microsoft can
 * change it without notice. That is why it is one provider among several here
 * rather than a hard dependency of the plugin.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER_PATH = path.join(HERE, '..', 'tts_worker.py')
const REQUEST_TIMEOUT_MS = 60000

/** Python executable used for edge-tts; override with DSH_READALOUD_PYTHON. */
export const pythonCommand = process.env.DSH_READALOUD_PYTHON || 'python'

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

/**
 * One long-lived `python tts_worker.py` speaking a line-JSON protocol.
 * Requests run one at a time; a hung or crashed worker is replaced.
 */
class EdgeTtsWorker {
  constructor() {
    this.child = null
    this.buffer = ''
    this.stderr = ''
    this.pending = new Map()
    this.queue = Promise.resolve()
  }

  /** @returns {import('node:child_process').ChildProcess} the live worker, spawning one when needed. */
  spawn() {
    if (this.child && !this.child.killed) return this.child
    const child = spawn(pythonCommand, [WORKER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    this.child = child
    this.buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-2000)
    })
    child.on('exit', () => {
      if (this.child === child) this.child = null
      this.failAll(new Error(this.stderrTip() || '语音合成进程已退出'))
    })
    child.on('error', (error) => {
      if (this.child === child) this.child = null
      this.failAll(error)
    })
    return child
  }

  stderrTip() {
    const tail = this.stderr.trim()
    if (!tail) return ''
    if (/No module named ['"]?edge_tts/.test(tail)) {
      return '缺少 edge-tts：请运行 python -m pip install -U edge-tts'
    }
    if (/ENOENT/.test(tail)) return '找不到 python，可设置环境变量 DSH_READALOUD_PYTHON 指向解释器'
    return tail.split(/\r?\n/).slice(-3).join(' ')
  }

  onData(chunk) {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      index = this.buffer.indexOf('\n')
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const entry = this.pending.get(message.id)
      if (!entry) continue
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.ok) entry.resolve(message)
      else entry.reject(new Error(message.error || '语音合成失败'))
    }
  }

  failAll(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  kill() {
    const child = this.child
    this.child = null
    this.buffer = ''
    if (!child) return
    try {
      child.kill()
    } catch {}
  }

  get alive() {
    return Boolean(this.child && !this.child.killed)
  }

  /**
   * Synthesize one request; queued so parallel sentences cannot interleave.
   * @param {{ text: string, voice: string, rate: string, pitch: string, out: string }} request
   * @returns {Promise<number>} elapsed milliseconds reported by the worker.
   */
  request(request) {
    const run = this.queue.then(() => this.runOnce(request))
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  runOnce(request) {
    return new Promise((resolve, reject) => {
      const child = this.spawn()
      if (!child.stdin || child.stdin.destroyed) {
        reject(new Error('语音合成进程不可用'))
        return
      }
      const id = randomUUID()
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.kill()
        reject(new Error('语音合成超时（60 秒），已重启语音进程'))
      }, REQUEST_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(`${JSON.stringify({ id, ...request })}\n`, (error) => {
        if (!error) return
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(this.stderrTip() || error.message))
      })
    })
  }
}

const worker = new EdgeTtsWorker()

/** Probe cache: one Python spawn per process is enough. */
let probeResult = null

/**
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string }>} whether Python can import edge-tts.
 */
function probeOnce() {
  if (probeResult) return probeResult
  probeResult = new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(pythonCommand, ['-c', 'import edge_tts; print("ok")'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
    } catch (error) {
      done({ ok: false, reason: '找不到 python', detail: String(error && error.message) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      done({ ok: false, reason: 'python 探测超时' })
    }, 10000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ ok: false, reason: '找不到 python', detail: String(error && error.message) })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0 && stdout.includes('ok')) {
        done({ ok: true })
        return
      }
      const tail = stderr.trim()
      if (/No module named ['"]?edge_tts/.test(tail)) {
        done({ ok: false, reason: '缺少 edge-tts', detail: '运行 python -m pip install -U edge-tts' })
        return
      }
      done({ ok: false, reason: 'python 无法导入 edge-tts', detail: tail.split(/\r?\n/).slice(-2).join(' ') })
    })
  })
  return probeResult
}

export function createEdgeProvider() {
  return {
    id: 'edge',
    label: 'Edge 在线 · 微软自然音',
    hint: '免费、联网；需要 python + edge-tts',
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
      return worker.request({ text: input.text, voice: input.voice, rate: '+0%', pitch: '+0Hz', out })
    },
    get wantsWarm() {
      return true
    },
    warmText: '嗯。',
    get alive() {
      return worker.alive
    },
    dispose() {
      worker.kill()
    },
  }
}