/**
 * sherpa-onnx provider: fully offline neural TTS on CPU, using a local model
 * bundle (Kokoro multi-language, which this plugin's scan can find on disk).
 *
 * No network, no key, no rate limit. Cost: it needs `pip install sherpa-onnx`
 * and a model directory containing model.onnx + voices.bin + tokens.txt plus
 * the auxiliary files (espeak-ng-data, dict, lexicons, rule fsts).
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readConfig } from './config.js'
import { pythonCommand } from './config.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER_PATH = path.join(HERE, 'sherpa_worker.py')
const REQUEST_TIMEOUT_MS = 120000
const LOAD_TIMEOUT_MS = 60000

/** Dropdown entries: kokoro voices are 1-based speaker ids. */
const VOICE_COUNT = 12
const VOICES = [
  { id: 'auto', label: '自动', hint: '离线 · 第 1 个音色' },
  ...Array.from({ length: VOICE_COUNT }, (_, index) => ({
    id: `k${index}`,
    label: `Kokoro ${index + 1}`,
    hint: index === 0 ? '离线 · 女声' : index === 1 ? '离线 · 男声' : '离线',
  })),
]

/** One long-lived `python sherpa_worker.py`, replaced when it dies. */
class SherpaWorker {
  constructor() {
    this.child = null
    this.modelDir = ''
    this.buffer = ''
    this.stderr = ''
    this.pending = new Map()
    this.queue = Promise.resolve()
  }

  /** @param {string} modelDir */
  spawn(modelDir) {
    if (this.child && !this.child.killed && this.modelDir === modelDir) return this.child
    this.kill()
    const child = spawn(pythonCommand, [WORKER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', SHERPA_MODEL_DIR: modelDir },
    })
    this.child = child
    this.modelDir = modelDir
    this.buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-3000)
    })
    child.on('exit', () => {
      if (this.child === child) this.child = null
      this.failAll(new Error(this.stderrTip() || '本地语音进程已退出'))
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
    if (/No module named ['"]?sherpa_onnx/.test(tail)) return '缺少 sherpa-onnx：python -m pip install -U sherpa-onnx'
    if (/ENOENT/.test(tail)) return '找不到 python，可设置 DSH_READALOUD_PYTHON'
    return tail.split(/\r?\n/).slice(-2).join(' ')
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
      if (message.ready) {
        this.onReady(message)
        continue
      }
      if (message.error && !message.id) {
        this.failAll(new Error(String(message.error)))
        continue
      }
      const entry = this.pending.get(message.id)
      if (!entry) continue
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.ok) entry.resolve(message)
      else entry.reject(new Error(message.error || '本地语音合成失败'))
    }
  }

  onReady(message) {
    const entry = this.pending.get('__load__')
    if (!entry) return
    this.pending.delete('__load__')
    clearTimeout(entry.timer)
    this.info = message
    entry.resolve(message)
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
    this.modelDir = ''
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
   * @param {{ text: string, sid: number, out: string }} request
   * @param {string} modelDir
   */
  request(request, modelDir) {
    const run = this.queue.then(() => this.runOnce(request, modelDir))
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  runOnce(request, modelDir) {
    return new Promise((resolve, reject) => {
      const child = this.spawn(modelDir)
      if (!child.stdin || child.stdin.destroyed) {
        reject(new Error('本地语音进程不可用'))
        return
      }
      const id = randomUUID()
      const pending = (promiseId, timeout, message) =>
        new Promise((done, fail) => {
          const timer = setTimeout(() => {
            this.pending.delete(promiseId)
            this.kill()
            fail(new Error(message))
          }, timeout)
          this.pending.set(promiseId, { resolve: done, reject: fail, timer })
        })
      // First request also waits for the model to load, so allow extra time once.
      const loadWait = this.info && this.info.modelDir === modelDir ? null : pending('__load__', LOAD_TIMEOUT_MS, '本地模型加载超时（60 秒）')
      const send = () => {
        child.stdin.write(`${JSON.stringify({ id, ...request })}\n`, (error) => {
          if (!error) return
          const entry = this.pending.get(id)
          if (entry) {
            clearTimeout(entry.timer)
            this.pending.delete(id)
            entry.reject(new Error(this.stderrTip() || error.message))
          }
        })
        return new Promise((done, fail) => {
          const timer = setTimeout(() => {
            this.pending.delete(id)
            this.kill()
            fail(new Error('本地语音合成超时（120 秒）'))
          }, REQUEST_TIMEOUT_MS)
          this.pending.set(id, { resolve: done, reject: fail, timer })
        })
      }
      const start = loadWait ? loadWait.then(send) : Promise.resolve().then(send)
      start.then(resolve, reject)
    })
  }
}

const worker = new SherpaWorker()

/** Directories searched when no model is configured. */
function searchRoots() {
  const home = os.homedir()
  // Likely places first: the walk is bounded, and one huge tree (the whole
  // profile) would otherwise eat the budget before Documents is reached.
  return [
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    path.join(home, 'models'),
    process.cwd(),
    path.join(home, 'AppData', 'Local'),
    home,
  ]
}

/**
 * @param {string} dir
 * @returns {boolean} whether this directory is a complete Kokoro bundle.
 */
function isKokoroBundle(dir) {
  try {
    return (
      fs.statSync(path.join(dir, 'model.onnx')).isFile() &&
      fs.statSync(path.join(dir, 'tokens.txt')).isFile() &&
      fs.statSync(path.join(dir, 'voices.bin')).isFile()
    )
  } catch {
    return false
  }
}

let modelCache = null
let modelCheckedAt = 0

/**
 * @param {boolean} [force]
 * @returns {string} the configured (or discovered) model directory, or ''.
 */
export function resolveModelDir(force) {
  if (!force && modelCache && Date.now() - modelCheckedAt < 60000) return modelCache.dir
  const candidates = []
  const config = readConfig()
  if (process.env.DSH_READALOUD_SHERPA_MODEL) candidates.push(process.env.DSH_READALOUD_SHERPA_MODEL)
  if (config && config.sherpa && typeof config.sherpa.model === 'string') {
    // Either the bundle directory or the model.onnx itself.
    const value = config.sherpa.model
    candidates.push(value.endsWith('.onnx') ? path.dirname(value) : value)
  }
  for (const candidate of candidates) {
    if (candidate && isKokoroBundle(candidate)) {
      modelCache = { dir: candidate }
      modelCheckedAt = Date.now()
      return candidate
    }
  }
  // Targeted pass first: the common layout is <root>/<project>/models/<bundle>,
  // which a bounded level-order walk can miss on a busy profile.
  const hit = (dir) => {
    modelCache = { dir }
    modelCheckedAt = Date.now()
    return dir
  }
  const subdirs = (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(dir, entry.name))
    } catch {
      return []
    }
  }
  for (const root of searchRoots()) {
    for (const level1 of subdirs(root)) {
      if (isKokoroBundle(level1)) return hit(level1)
      for (const level2 of subdirs(level1)) {
        if (isKokoroBundle(level2)) return hit(level2)
        for (const level3 of subdirs(path.join(level2, 'models'))) {
          if (isKokoroBundle(level3)) return hit(level3)
        }
      }
    }
  }
  // No configuration: look for one, so a machine that already has a bundle
  // works without touching any file.
  const started = Date.now()
  const skip = new Set(['node_modules', '.git', '__pycache__', 'venv', '.venv', 'site-packages', 'Temp', 'tmp'])
  let queue = searchRoots()
    .filter((dir) => {
      try {
        return fs.statSync(dir).isDirectory()
      } catch {
        return false
      }
    })
    .map((dir) => ({ dir, depth: 0 }))
  let entries = 0
  while (queue.length && Date.now() - started < 2500 && entries < 30000) {
    const next = []
    for (const item of queue) {
      let names
      try {
        names = fs.readdirSync(item.dir, { withFileTypes: true })
      } catch {
        continue
      }
      if (isKokoroBundle(item.dir)) {
        modelCache = { dir: item.dir }
        modelCheckedAt = Date.now()
        return item.dir
      }
      for (const entry of names) {
        entries += 1
        if (entries > 30000) break
        if (!entry.isDirectory()) continue
        if (item.depth >= 4) continue
        if (skip.has(entry.name) || entry.name.startsWith('.')) continue
        next.push({ dir: path.join(item.dir, entry.name), depth: item.depth + 1 })
      }
    }
    queue = next
  }
  modelCache = { dir: '' }
  modelCheckedAt = Date.now()
  return ''
}

/** @returns {Promise<{ ok: boolean, reason?: string, detail?: string }>} */
function probeOnce() {
  const dir = resolveModelDir()
  if (!dir) {
    return Promise.resolve({
      ok: false,
      reason: '没找到本地模型',
      detail: '需要一份 Kokoro 模型目录（model.onnx + voices.bin + tokens.txt），可在「搜索本地 TTS」里找到后填进 ~/.dsh/readaloud.json 的 sherpa.model',
    })
  }
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(pythonCommand, ['-c', 'import sherpa_onnx; print("ok")'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
    } catch (error) {
      resolve({ ok: false, reason: '找不到 python', detail: String(error && error.message) })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      resolve({ ok: false, reason: 'python 探测超时' })
    }, 15000)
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
      resolve({ ok: false, reason: '找不到 python', detail: String(error && error.message) })
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0 && stdout.includes('ok')) {
        resolve({ ok: true, detail: dir })
        return
      }
      const tail = stderr.trim()
      if (/No module named ['"]?sherpa_onnx/.test(tail)) {
        resolve({ ok: false, reason: '缺少 sherpa-onnx', detail: 'python -m pip install -U sherpa-onnx' })
        return
      }
      resolve({ ok: false, reason: 'python 无法导入 sherpa_onnx', detail: tail.split(/\r?\n/).slice(-2).join(' ') })
    })
  })
}

export function createSherpaProvider() {
  return {
    id: 'sherpa',
    label: '本地 Kokoro · 离线',
    hint: '完全离线；需要 python + sherpa-onnx 和一份模型',
    ext: 'wav',
    contentType: 'audio/wav',
    defaultVoice: 'k0',
    voices: () => VOICES,
    probe: probeOnce,
    /**
     * @param {string} text
     * @param {string} requested
     * @returns {string} voice id handed to synthesize.
     */
    resolveVoice(text, requested) {
      if (requested && /^k\d{1,3}$/.test(requested)) return requested
      return 'k0'
    },
    /**
     * @param {{ text: string, voice: string }} input
     * @param {string} out
     */
    async synthesize(input, out) {
      const dir = resolveModelDir()
      if (!dir) throw new Error('本地模型目录不见了，重新搜索一次')
      const match = /^k(\d{1,3})$/.exec(input.voice || '')
      const sid = match ? Number(match[1]) : 0
      return worker.request({ text: input.text, sid, out }, dir)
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