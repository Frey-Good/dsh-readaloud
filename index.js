/**
 * Host half of dsh-readaloud.
 *
 * Turns text into audio over HTTP and streams it back, with a disk cache keyed
 * by engine + voice + text so a re-read is instant. The actual synthesis lives
 * behind the provider interface in ./providers: Edge's online neural voices by
 * default, DeepSeek's official TTS, offline sherpa-onnx Kokoro, macOS `say`,
 * Windows SAPI, or any OpenAI-compatible endpoint.
 *
 * Every route admits only the same-origin browser session that loaded the app
 * (see `admit`); there is no route that writes files outside the cache or runs
 * a user-supplied program.
 *
 * The Client half owns every pixel: the speaker button and its panel on each
 * finalized answer, plus the auto-read switch.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { catalog, chooseProvider, disposeProviders, providerById } from './providers/index.js'

const BASE = '/dsh-readaloud'
const SPEAK_PATH = `${BASE}/speak`
const PROVIDERS_PATH = `${BASE}/providers`
const STATUS_PATH = `${BASE}/status`
const WARM_PATH = `${BASE}/warm`
const REPORT_PATH = `${BASE}/report`
const MAX_TEXT = 12000
const CACHE_KEEP = 240
const AUDIO_FILE = /\.(mp3|wav|m4a|aac|ogg|opus|flac|webm)$/i

/** The browser route needs the web server; without it this plugin stays inactive. */
export const inject = ['webServer']

/** Cache files currently being synthesized, keyed by final path. */
const inflight = new Map()

/** Directories whose stale partials were already swept in this process. */
const sweptDirs = new Set()

/** @returns {string} the cache directory, created on first use. */
function cacheDir() {
  const dir = path.join(os.tmpdir(), 'dsh-readaloud-cache')
  fs.mkdirSync(dir, { recursive: true })
  sweepPartials(dir)
  return dir
}

/**
 * Remove `.part` files a killed synthesis left behind; they are never cache hits.
 * @param {string} dir
 */
function sweepPartials(dir) {
  if (sweptDirs.has(dir)) return
  sweptDirs.add(dir)
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.endsWith('.part')) continue
    try {
      const stat = fs.statSync(path.join(dir, name))
      if (Date.now() - stat.mtimeMs > 60_000) fs.unlinkSync(path.join(dir, name))
    } catch {}
  }
}

/**
 * @param {string} providerId
 * @param {string} voice
 * @param {string} text
 * @returns {string} stable cache file name for one synthesis input.
 */
function cacheKey(providerId, voice, text) {
  return createHash('sha256').update(`${providerId}|${voice}|${text}`).digest('hex')
}

/** Drop the oldest cached clips once the cache grows past CACHE_KEEP. */
function pruneCache(dir) {
  let entries
  try {
    entries = fs
      .readdirSync(dir)
      .filter((name) => AUDIO_FILE.test(name))
      .map((name) => {
        try {
          return { name, time: fs.statSync(path.join(dir, name)).mtimeMs }
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return
  }
  if (entries.length <= CACHE_KEEP) return
  entries.sort((a, b) => a.time - b.time)
  for (const entry of entries.slice(0, entries.length - CACHE_KEEP)) {
    try {
      fs.unlinkSync(path.join(dir, entry.name))
    } catch {}
  }
}

/**
 * Normalize request text: strip control characters, collapse whitespace, bound length.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeText(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT)
}

/**
 * @param {unknown} raw
 * @returns {string} the requested voice, bounded and stripped of control characters.
 */
function normalizeVoice(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 80)
}

/**
 * Resolve (synthesizing on a cache miss) the audio file for one request.
 * Concurrent requests for the same clip share one synthesis, so a stop-then-play
 * on the same sentence does not pay for the audio twice.
 * @param {any} provider
 * @param {{ text: string, voice: string }} input
 * @returns {Promise<{ file: string, contentType: string, cached: boolean }>}
 */
async function resolveClip(provider, input) {
  const dir = cacheDir()
  const contentType = provider.contentType
  const file = path.join(dir, `${cacheKey(provider.id, input.voice, input.text)}.${provider.ext}`)
  try {
    if (fs.statSync(file).size > 0) return { file, contentType, cached: true }
  } catch {}
  let pending = inflight.get(file)
  if (!pending) {
    // Synthesize beside the target and rename on success: a killed process can
    // leave a zero-length file, which would then look like a cache hit forever.
    const partial = `${file}.part`
    pending = provider
      .synthesize({ text: input.text, voice: input.voice }, partial)
      .then(() => {
        const size = fs.statSync(partial).size
        if (!size) throw new Error('语音合成返回了空文件')
        fs.renameSync(partial, file)
        pruneCache(dir)
        return { file, contentType, cached: false }
      })
      .catch((error) => {
        try {
          fs.rmSync(partial, { force: true })
        } catch {}
        throw error
      })
      .finally(() => {
        inflight.delete(file)
      })
    inflight.set(file, pending)
  }
  return pending
}

/**
 * Stream one cached clip, honoring a single byte range so the audio element can seek.
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {string} file
 * @param {string} contentType
 */
function streamClip(request, response, file, contentType) {
  const stat = fs.statSync(file)
  const headers = {
    'content-type': contentType,
    'cache-control': 'private, max-age=86400',
    'accept-ranges': 'bytes',
  }
  const range = request.headers.range
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0
      const end = match[2] ? Number.parseInt(match[2], 10) : stat.size - 1
      if (!Number.isFinite(start) || start >= stat.size) {
        response.writeHead(416, { 'content-range': `bytes */${stat.size}` })
        response.end()
        return
      }
      const last = Math.min(end, stat.size - 1)
      response.writeHead(206, {
        ...headers,
        'content-length': last - start + 1,
        'content-range': `bytes ${start}-${last}/${stat.size}`,
      })
      if (request.method === 'HEAD') response.end()
      else fs.createReadStream(file, { start, end: last }).pipe(response)
      return
    }
  }
  response.writeHead(200, { ...headers, 'content-length': stat.size })
  if (request.method === 'HEAD') response.end()
  else fs.createReadStream(file).pipe(response)
}

/**
 * Admit a request through the Connection fence when that service exists, the way
 * other local routes do, so another site cannot synthesize through this port.
 * @param {any} ctx
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @returns {boolean} whether the handler may continue.
 */
function admit(ctx, request, response) {
  let connection
  try {
    connection = ctx.get?.('connection')
  } catch {
    connection = null
  }
  if (!connection?.admit) return true
  let verdict
  try {
    verdict = connection.admit(request)
  } catch {
    response.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({ error: 'forbidden' }))
    return false
  }
  if (verdict && typeof verdict === 'object' && 'rejection' in verdict) {
    response.writeHead(verdict.rejection, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({ error: verdict.rejection === 401 ? 'unauthorized' : 'forbidden' }))
    return false
  }
  return true
}

/**
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {string} message
 */
function sendError(response, status, message) {
  if (response.headersSent) {
    try {
      response.end()
    } catch {}
    return
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify({ error: message }))
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @returns {URL|null} the parsed request URL, or null when it is malformed.
 */
function parseUrl(request) {
  try {
    return new URL(request.url || '/', 'http://127.0.0.1')
  } catch {
    return null
  }
}

/**
 * Build the speak handler bound to the plugin context.
 * @param {any} ctx
 */
function speakHandler(ctx) {
  return async (request, response) => {
    if (!admit(ctx, request, response)) return
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    const url = parseUrl(request)
    if (!url) {
      sendError(response, 400, 'bad request')
      return
    }
    const text = normalizeText(url.searchParams.get('text'))
    if (!text) {
      sendError(response, 400, '没有要朗读的内容')
      return
    }
    const rawVoice = normalizeVoice(url.searchParams.get('voice'))
    let provider
    try {
      provider = await chooseProvider(url.searchParams.get('provider'))
    } catch (error) {
      sendError(response, 503, error instanceof Error ? error.message : String(error))
      return
    }
    const voice = provider.resolveVoice(text, rawVoice)
    try {
      const clip = await resolveClip(provider, { text, voice })
      streamClip(request, response, clip.file, clip.contentType)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sendError(response, 502, message)
    }
  }
}

/**
 * @param {any} ctx
 */
function providersHandler(ctx) {
  return async (request, response) => {
    if (!admit(ctx, request, response)) return
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }    try {
      const rows = await catalog()
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ providers: rows }))
    } catch (error) {
      sendError(response, 500, error instanceof Error ? error.message : String(error))
    }
  }
}


/**
 * @param {any} ctx
 */
function statusHandler(ctx) {
  return async (request, response) => {
    if (!admit(ctx, request, response)) return
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }    let cacheFiles = 0
    try {
      cacheFiles = fs.readdirSync(cacheDir()).filter((name) => AUDIO_FILE.test(name)).length
    } catch {}
    let rows = []
    try {
      rows = (await catalog()).map((row) => ({ id: row.id, available: row.available, reason: row.reason }))
    } catch {}
    const edge = providerById('edge')
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(
      JSON.stringify({
        ok: true,
        platform: process.platform,
        providers: rows,
        workerAlive: Boolean(edge && edge.alive),
        cacheFiles,
        maxText: MAX_TEXT,
      }),
    )
  }
}

/**
 * Prime the selected engine so the first sentence the user asks for does not pay
 * a one-off cold start (Edge's first request can take ten seconds).
 * @param {any} ctx
 */
function warmHandler(ctx) {
  return async (request, response) => {
    if (!admit(ctx, request, response)) return
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }    const url = parseUrl(request)
    try {
      const provider = await chooseProvider(url ? url.searchParams.get('provider') : null)
      if (!provider.wantsWarm) {
        response.writeHead(204, { 'cache-control': 'no-store' })
        response.end()
        return
      }
      const text = normalizeText(provider.warmText || '嗯。')
      const voice = provider.resolveVoice(text, 'auto')
      await resolveClip(provider, { text, voice })
      response.writeHead(204, { 'cache-control': 'no-store' })
      response.end()
    } catch (error) {
      sendError(response, 502, error instanceof Error ? error.message : String(error))
    }
  }
}



/**
 * Record one reading-highlight attempt so a lookup that finds nothing can be
 * diagnosed without asking the reader to open devtools.
 * @param {any} ctx
 */
function reportHandler(ctx) {
  return async (request, response) => {
    if (!admit(ctx, request, response)) return
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    const url = parseUrl(request)
    if (!url) {
      sendError(response, 400, 'bad request')
      return
    }
    try {
      const raw = url.searchParams.get('data') || ''
      let body = {}
      try {
        body = JSON.parse(raw)
      } catch {
        body = { raw: raw.slice(0, 2000) }
      }
      const line = JSON.stringify({ at: new Date().toISOString(), ...body })
      fs.appendFileSync(path.join(os.homedir(), '.dsh', 'readaloud-highlight.jsonl'), `${line}\n`)
      response.writeHead(204, { 'cache-control': 'no-store' })
      response.end()
    } catch (error) {
      sendError(response, 500, error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * Register the routes for the lifetime of this plugin.
 * @param {any} ctx
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: SPEAK_PATH, handler: speakHandler(ctx) }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: PROVIDERS_PATH, handler: providersHandler(ctx) }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: STATUS_PATH, handler: statusHandler(ctx) }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: WARM_PATH, handler: warmHandler(ctx) }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: REPORT_PATH, handler: reportHandler(ctx) }))
  ctx.effect(() => () => disposeProviders())
}
