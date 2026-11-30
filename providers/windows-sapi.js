/**
 * Windows provider: the SAPI 5 voices through System.Speech.
 *
 * Offline and always present (Windows ships at least one voice), but these are
 * the older concatenative voices — Microsoft Huihui / Kangkang on a Chinese
 * Windows. Worth keeping as the "no Python, no network" fallback; the Edge
 * provider is the one to prefer for quality.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SHELLS = ['powershell.exe', 'pwsh.exe']

let scriptSeq = 0
/** @type {{ name: string, culture: string, gender: string }[]|null} */
let cachedVoices = null
/** @type {Promise<{ ok: boolean, reason?: string, detail?: string }>|null} */
let probeResult = null

/**
 * Single-quote a value for a PowerShell single-quoted string.
 * @param {string} value
 * @returns {string}
 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * Run a PowerShell script file, trying Windows PowerShell then pwsh.
 * @param {string} script
 * @returns {Promise<string>} stdout
 */
function runPowerShell(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-readaloud-ps-'))
  const file = path.join(dir, `run-${++scriptSeq}.ps1`)
  fs.writeFileSync(file, `$ErrorActionPreference = 'Stop'\n${script}\n`, 'utf8')
  const attempt = (index) =>
    new Promise((resolve, reject) => {
      const shell = SHELLS[index]
      if (!shell) {
        reject(new Error('找不到 PowerShell'))
        return
      }
      const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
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
      child.on('error', (error) => {
        if (error && error.code === 'ENOENT' && index + 1 < SHELLS.length) resolve(attempt(index + 1))
        else reject(error)
      })
      child.on('exit', (code) => {
        if (code === 0) resolve(stdout)
        else reject(new Error(stderr.trim().split(/\r?\n/).slice(-2).join(' ') || `PowerShell 退出码 ${code}`))
      })
    })
  return attempt(0).finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
}

async function listVoices() {
  if (cachedVoices) return cachedVoices
  const stdout = await runPowerShell(
    [
      'Add-Type -AssemblyName System.Speech',
      '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      'foreach ($v in $synth.GetInstalledVoices()) {',
      '  $info = $v.VoiceInfo',
      '  "$($info.Name)|$($info.Culture.Name)|$($info.Gender)"',
      '}',
      '$synth.Dispose()',
    ].join('\n'),
  )
  const voices = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, culture, gender] = line.split('|')
      return { name: (name || '').trim(), culture: (culture || '').trim(), gender: (gender || '').trim() }
    })
    .filter((voice) => voice.name)
  cachedVoices = voices
  return voices
}

function probeOnce() {
  if (probeResult) return probeResult
  probeResult = (async () => {
    if (process.platform !== 'win32') {
      return { ok: false, reason: '只在 Windows 上可用', detail: '这台机器是 ' + process.platform }
    }
    try {
      const voices = await listVoices()
      if (!voices.length) return { ok: false, reason: '系统里没有安装 SAPI 语音' }
      return { ok: true, detail: `${voices.length} 个系统语音` }
    } catch (error) {
      return { ok: false, reason: '无法调用 PowerShell', detail: String(error && error.message) }
    }
  })()
  return probeResult
}

/**
 * @param {string} text
 * @param {string} requested
 * @returns {string} an installed SAPI voice name, or '' for the system default.
 */
function pickVoice(text, requested) {
  const voices = cachedVoices || []
  const byName = (name) => voices.find((voice) => voice.name.toLowerCase() === String(name).toLowerCase())
  if (requested && requested !== 'auto' && requested !== '') {
    const match = byName(requested)
    if (match) return match.name
  }
  const chinese = /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text)
  const wanted = chinese ? /^zh/i : /^en/i
  const preferred = chinese
    ? ['Microsoft Huihui Desktop', 'Microsoft Yaoyao', 'Microsoft Kangkang', 'Microsoft Hanhan']
    : ['Microsoft Zira Desktop', 'Microsoft David Desktop', 'Microsoft Mark']
  for (const name of preferred) {
    const match = byName(name)
    if (match) return match.name
  }
  const language = voices.find((voice) => wanted.test(voice.culture))
  return language ? language.name : voices.length ? voices[0].name : ''
}

export function createWindowsSapiProvider() {
  return {
    id: 'windows-sapi',
    label: 'Windows 系统语音（离线）',
    hint: '免费、离线；机器自带的 SAPI 语音，音质一般',
    ext: 'wav',
    contentType: 'audio/wav',
    defaultVoice: '',
    voices: async () => {
      const voices = await listVoices()
      return [{ id: 'auto', label: '自动', hint: '中文用系统中文语音，英文用英文语音' }].concat(
        voices.map((voice) => ({
          id: voice.name,
          label: voice.name.replace(/^Microsoft\s+/, '').replace(/\s+(Desktop|Mobile)$/, ''),
          hint: [voice.culture, voice.gender === 'Female' ? '女声' : voice.gender === 'Male' ? '男声' : '']
            .filter(Boolean)
            .join(' · '),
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
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-readaloud-sapi-'))
      const textFile = path.join(dir, 'text.txt')
      fs.writeFileSync(textFile, input.text, 'utf8')
      const voice = pickVoice(input.text, input.voice)
      const script = [
        'Add-Type -AssemblyName System.Speech',
        `$text = [IO.File]::ReadAllText(${psQuote(textFile)}, [Text.Encoding]::UTF8)`,
        '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
        `$synth.SetOutputToWaveFile(${psQuote(out)})`,
        voice ? `try { $synth.SelectVoice(${psQuote(voice)}) } catch { }` : '',
        '$synth.Rate = 0',
        '$synth.Speak($text)',
        '$synth.Dispose()',
      ]
        .filter(Boolean)
        .join('\n')
      try {
        await runPowerShell(script)
      } finally {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {}
      }
    },
    wantsWarm: false,
    dispose() {},
  }
}