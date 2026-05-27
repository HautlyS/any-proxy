#!/usr/bin/env tsx
import { spawn, execSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { createInterface } from 'node:readline'

const ROOT = resolve(import.meta.dirname, '..')
const KEYS_FILE = resolve(ROOT, 'keys.json')
const RUN_DIR = resolve(ROOT, 'run')
const STATUS_FILE = resolve(RUN_DIR, 'proxy.status')
const ENV_FILE = resolve(ROOT, '.env')

function ensureRunDir() {
  if (!existsSync(RUN_DIR)) mkdirSync(RUN_DIR, { recursive: true })
}

interface KeysConfig {
  keys: string[]
  current: number
}

function loadKeys(): KeysConfig {
  try {
    return JSON.parse(readFileSync(KEYS_FILE, 'utf-8'))
  } catch {
    return { keys: [], current: 0 }
  }
}

function saveKeys(cfg: KeysConfig) {
  writeFileSync(KEYS_FILE, JSON.stringify(cfg, null, 2) + '\n')
}

function readEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  try {
    for (const line of readFileSync(ENV_FILE, 'utf-8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx === -1) continue
      env[trimmed.slice(0, eqIdx).trim()] = trimmed.slice(eqIdx + 1).trim()
    }
  } catch {}
  return env
}

function writeStatus(keyIdx: number, keyPrefix: string, pid: number | null, status: string) {
  ensureRunDir()
  writeFileSync(STATUS_FILE, JSON.stringify({
    keyIndex: keyIdx,
    keyPrefix,
    pid,
    status,
    updated: new Date().toISOString(),
  }, null, 2) + '\n')
}

function getActiveKeyLabel(key: string): string {
  if (key.length > 16) return key.slice(0, 8) + '...' + key.slice(-8)
  return key
}

function isRateLimitOrTimeout(line: string): boolean {
  const lower = line.toLowerCase()
  if (lower.includes('429') && (lower.includes('too many') || lower.includes('rate'))) return true
  if (lower.includes('401') && lower.includes('unauthorized')) return true
  if (lower.includes('403') && lower.includes('forbidden')) return true
  if (lower.includes('timed out') || lower.includes('timeout')) return true
  if (lower.includes('econnrefused') || lower.includes('econnreset')) return true
  if (lower.includes('rate limit') || lower.includes('rate_limit')) return true
  if (lower.includes('502') && lower.includes('bad gateway')) return true
  if (lower.includes('504') && lower.includes('gateway timeout')) return true
  return false
}

function isAuthError(line: string): boolean {
  const lower = line.toLowerCase()
  if (lower.includes('401') && lower.includes('unauthorized')) return true
  if (lower.includes('403') && lower.includes('forbidden')) return true
  if (lower.includes('create conversation failed') && (lower.includes('401') || lower.includes('403'))) return true
  return false
}

let rotating = false
let currentProxy: ReturnType<typeof spawn> | null = null

function startProxy(keyIdx: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const cfg = loadKeys()
    if (cfg.keys.length === 0) {
      console.error('[proxy-ctl] No API keys configured')
      process.exit(1)
    }

    const idx = keyIdx % cfg.keys.length
    const apiKey = cfg.keys[idx]
    const keyLabel = getActiveKeyLabel(apiKey)

    console.log(`[proxy-ctl] Starting proxy with key [${idx + 1}/${cfg.keys.length}] ${keyLabel}`)

    // Build env with current key
    const baseEnv = { ...process.env, ...readEnv() }
    baseEnv.OPENHANDS_API_KEY = apiKey

    const child = spawn(
      resolve(ROOT, 'node_modules/.bin/tsx'),
      [resolve(ROOT, 'src/index.ts')],
      {
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: ROOT,
      }
    )

    currentProxy = child
    writeStatus(idx, keyLabel, child.pid ?? null, 'running')

    let errorBuffer = ''

    child.stdout?.on('data', (data: Buffer) => {
      const text = data.toString()
      process.stdout.write(text)
    })

    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString()
      process.stderr.write(text)
      errorBuffer += text

      // Keep only last 16KB
      if (errorBuffer.length > 16384) {
        errorBuffer = errorBuffer.slice(-8192)
      }
    })

    const checkErrors = setInterval(() => {
      if (rotating || !errorBuffer) return

      const lines = errorBuffer.split('\n')
      let shouldRotate = false
      let reason = ''

      for (const line of lines) {
        if (isRateLimitOrTimeout(line) || isAuthError(line)) {
          shouldRotate = true
          reason = line.trim().slice(0, 120)
          break
        }
      }

      if (shouldRotate) {
        rotating = true
        clearInterval(checkErrors)
        console.error(`\n[proxy-ctl] Detected issue: ${reason}`)
        console.error(`[proxy-ctl] Rotating to next API key...`)

        child.kill('SIGTERM')
        setTimeout(() => {
          if (currentProxy === child) currentProxy = null
          rotateToNext(idx)
        }, 2000)
      }
    }, 3000)

    child.on('exit', (code, signal) => {
      clearInterval(checkErrors)
      if (currentProxy === child) currentProxy = null
      console.error(`[proxy-ctl] Proxy exited (code=${code}, signal=${signal})`)

      if (!rotating) {
        // Unexpected exit - restart with same key
        rotating = true
        setTimeout(() => {
          rotating = false
          startProxy(idx)
        }, 3000)
      }
      resolvePromise()
    })

    // Give it a moment to start
    setTimeout(() => {
      resolvePromise()
    }, 2000)
  })
}

function rotateToNext(currentIdx: number) {
  rotating = true
  const cfg = loadKeys()
  if (cfg.keys.length === 0) {
    console.error('[proxy-ctl] No keys left to rotate to')
    process.exit(1)
  }

  const nextIdx = (currentIdx + 1) % cfg.keys.length
  cfg.current = nextIdx
  saveKeys(cfg)
  writeStatus(nextIdx, getActiveKeyLabel(cfg.keys[nextIdx]), null, 'rotating')

  rotating = false
  startProxy(nextIdx)
}

// ─── CLI ─────────────────────────────────────────────────────────

async function cmdServe() {
  const cfg = loadKeys()
  if (cfg.keys.length === 0) {
    console.error('[proxy-ctl] No API keys configured. Use "any-proxy-ctl key add <key>" first.')
    process.exit(1)
  }
  writeStatus(cfg.current, getActiveKeyLabel(cfg.keys[cfg.current]), null, 'starting')
  await startProxy(cfg.current)
}

function cmdStatus() {
  ensureRunDir()
  const pidFile = resolve(RUN_DIR, 'proxy.pid')
  let pid: number | null = null
  try {
    pid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10)
    // Check if process is alive
    try { process.kill(pid, 0) } catch { pid = null }
  } catch {}

  let status = 'stopped'
  let keyIdx = 0
  let keyPrefix = ''
  try {
    const s = JSON.parse(readFileSync(STATUS_FILE, 'utf-8'))
    status = s.status || 'unknown'
    keyIdx = s.keyIndex ?? 0
    keyPrefix = s.keyPrefix || ''
  } catch {}

  const cfg = loadKeys()
  const totalKeys = cfg.keys.length
  const allKeys = cfg.keys.map((k, i) => {
    const active = i === keyIdx ? ' << active' : ''
    return `  ${i + 1}. ${getActiveKeyLabel(k)}${active}`
  }).join('\n')

  console.log(`Status:     ${status}`)
  console.log(`PID:        ${pid || 'N/A'}`)
  console.log(`Active key: ${keyIdx + 1}/${totalKeys} (${keyPrefix})`)
  console.log(`Keys:\n${allKeys}`)
}

async function cmdKey(args: string[]) {
  const sub = args[0]
  const cfg = loadKeys()

  if (sub === 'list' || !sub) {
    if (cfg.keys.length === 0) {
      console.log('No API keys configured.')
      return
    }
    cfg.keys.forEach((k, i) => {
      const active = i === cfg.current ? ' (active)' : ''
      console.log(`  ${i + 1}. ${getActiveKeyLabel(k)}${active}`)
    })
    return
  }

  if (sub === 'add') {
    const key = args[1]
    if (!key) { console.error('Usage: any-proxy-ctl key add <key>'); process.exit(1) }
    if (cfg.keys.includes(key)) { console.log('Key already exists.'); return }
    cfg.keys.push(key)
    saveKeys(cfg)
    console.log(`Added key ${cfg.keys.length}: ${getActiveKeyLabel(key)}`)
    return
  }

  if (sub === 'rm' || sub === 'remove') {
    const target = args[1]
    if (!target) { console.error('Usage: any-proxy-ctl key rm <index|prefix>'); process.exit(1) }
    const idx = parseInt(target, 10)
    if (!isNaN(idx) && idx >= 1 && idx <= cfg.keys.length) {
      const removed = cfg.keys.splice(idx - 1, 1)
      if (cfg.current >= cfg.keys.length && cfg.keys.length > 0) cfg.current = 0
      if (cfg.keys.length === 0) cfg.current = 0
      saveKeys(cfg)
      console.log(`Removed key: ${getActiveKeyLabel(removed[0])}`)
    } else {
      // Try matching by prefix
      const matchIdx = cfg.keys.findIndex(k => k.startsWith(target))
      if (matchIdx === -1) { console.error('No key matches that prefix.'); process.exit(1) }
      const removed = cfg.keys.splice(matchIdx, 1)
      if (cfg.current >= cfg.keys.length && cfg.keys.length > 0) cfg.current = 0
      if (cfg.keys.length === 0) cfg.current = 0
      saveKeys(cfg)
      console.log(`Removed key: ${getActiveKeyLabel(removed[0])}`)
    }
    return
  }

  console.error(`Unknown subcommand: ${sub}. Use: list, add <key>, rm <index|prefix>`)
  process.exit(1)
}

async function cmdRotate() {
  const cfg = loadKeys()
  if (cfg.keys.length < 2) {
    console.error('Need at least 2 keys to rotate.')
    process.exit(1)
  }

  // Signal the running proxy to rotate
  let pid: number | null = null
  try {
    const s = JSON.parse(readFileSync(STATUS_FILE, 'utf-8'))
    pid = s.pid
  } catch {}

  if (pid) {
    try { process.kill(pid, 'SIGTERM') } catch {}
    console.log('Signaled proxy to restart with next key.')
  } else {
    const nextIdx = (cfg.current + 1) % cfg.keys.length
    cfg.current = nextIdx
    saveKeys(cfg)
    console.log(`Rotated to key ${nextIdx + 1}: ${getActiveKeyLabel(cfg.keys[nextIdx])}`)
  }
}

function cmdLog() {
  execSync('journalctl --user -u universal-proxy --no-pager -n 50 -f', { stdio: 'inherit' })
}

function cmdRestart() {
  execSync('systemctl --user restart universal-proxy', { stdio: 'inherit' })
  cmdStatus()
}

// ─── Main ────────────────────────────────────────────────────────

const cmd = process.argv[2]

if (cmd === 'serve' || !cmd) {
  cmdServe().catch(err => { console.error('[proxy-ctl] Fatal:', err); process.exit(1) })
} else if (cmd === 'status') {
  cmdStatus()
} else if (cmd === 'key') {
  cmdKey(process.argv.slice(3)).catch(err => { console.error(err); process.exit(1) })
} else if (cmd === 'rotate') {
  cmdRotate().catch(err => { console.error(err); process.exit(1) })
} else if (cmd === 'log') {
  cmdLog()
} else if (cmd === 'restart') {
  cmdRestart()
} else if (cmd === 'stop') {
  execSync('systemctl --user stop universal-proxy', { stdio: 'inherit' })
  console.log('Proxy stopped.')
} else if (cmd === 'start') {
  execSync('systemctl --user start universal-proxy', { stdio: 'inherit' })
  cmdStatus()
} else if (cmd === 'help' || cmd === '--help') {
  console.log(`
Usage: any-proxy-ctl <command> [args]

Commands:
  serve           Start the proxy with auto key rotation (for systemd)
  start           Start via systemd
  stop            Stop via systemd
  restart         Restart via systemd
  status          Show proxy status and active key
  rotate          Force rotate to next API key
  log             Follow proxy logs

Key management:
  key list        List all API keys
  key add <key>   Add a new API key
  key rm <idx>    Remove a key by index or prefix
`)
} else {
  console.error(`Unknown command: ${cmd}. Use "any-proxy-ctl help" for usage.`)
  process.exit(1)
}
