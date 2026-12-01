/**
 * The provider registry: one small interface, several voices to fill it with.
 *
 * A provider is a plain object:
 *
 *     {
 *       id, label, hint, ext, contentType, defaultVoice,
 *       voices(): Promise<{ id, label, hint }[]>,
 *       probe(): Promise<{ ok, reason?, detail? }>,
 *       resolveVoice(text, requested): string,
 *       synthesize({ text, voice }, outPath): Promise<void>,
 *       wantsWarm?: boolean, warmText?: string, dispose?(): void
 *     }
 *
 * Adding another engine means adding one file with that shape and one line in
 * `createAll()` — the routes, the cache, and the settings panel all follow.
 */
import { createDeepSeekProvider } from './deepseek.js'
import { createEdgeProvider } from './edge-native.js'
import { createMacSayProvider } from './macos-say.js'
import { createSherpaProvider } from './sherpa.js'
import { createWindowsSapiProvider } from './windows-sapi.js'
import { createOpenAiProvider } from './openai.js'

/** @type {any[]|null} */
let instances = null

/** @returns {any[]} every provider in preference order. */
export function providerList() {
  if (!instances) {
    instances = [
      createEdgeProvider(),
      createDeepSeekProvider(),
      createSherpaProvider(),
      createMacSayProvider(),
      createWindowsSapiProvider(),
      createOpenAiProvider(),
    ]
  }
  return instances
}

/**
 * @param {string} id
 * @returns {any|undefined} the provider with that id.
 */
export function providerById(id) {
  return providerList().find((provider) => provider.id === id)
}

/** @type {{ value: any[], at: number }|null} */
let catalogCache = null
const CATALOG_MS = 3000

/**
 * Availability plus voices for every provider; the client renders this directly.
 * @returns {Promise<{ id: string, label: string, hint: string, available: boolean, reason: string, detail: string, ext: string, voices: any[] }[]>}
 */
export async function catalog() {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_MS) return catalogCache.value
  const rows = []
  for (const provider of providerList()) {
    let probe = { ok: false, reason: '探测失败' }
    try {
      probe = await provider.probe()
    } catch (error) {
      probe = { ok: false, reason: '探测失败', detail: String(error && error.message) }
    }
    let voices = []
    if (probe.ok) {
      try {
        voices = await provider.voices()
      } catch (error) {
        probe = { ok: false, reason: '读取音色失败', detail: String(error && error.message) }
      }
    }
    rows.push({
      id: provider.id,
      label: provider.label,
      hint: provider.hint,
      available: Boolean(probe.ok),
      reason: probe.reason || '',
      detail: probe.detail || '',
      ext: provider.ext,
      defaultVoice: provider.defaultVoice || '',
      voices,
    })
  }
  catalogCache = { value: rows, at: Date.now() }
  return rows
}

/**
 * @param {string} requested - a provider id, or 'auto'/'', which means "first available".
 * @returns {Promise<any>} the provider to use.
 */
export async function chooseProvider(requested) {
  const wanted = String(requested || 'auto').trim()
  if (wanted && wanted !== 'auto') {
    const provider = providerById(wanted)
    if (!provider) throw new Error(`未知的语音引擎：${wanted}`)
    const probe = await provider.probe()
    if (!probe.ok) throw new Error(`${provider.label} 不可用：${probe.reason || '探测失败'}`)
    return provider
  }
  const rows = await catalog()
  const first = rows.find((row) => row.available)
  if (!first) {
    const reasons = rows.map((row) => `${row.label}：${row.reason || '不可用'}`).join('；')
    throw new Error(`没有可用的语音引擎。${reasons}`)
  }
  return providerById(first.id)
}

/** Release every provider's long-lived resources. */
export function disposeProviders() {
  for (const provider of providerList()) {
    try {
      provider.dispose?.()
    } catch {}
  }
  catalogCache = null
}
