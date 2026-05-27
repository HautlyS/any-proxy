import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function loadEnv() {
  try {
    const envPath = resolve(process.cwd(), '.env')
    const content = readFileSync(envPath, 'utf-8')
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx === -1) continue
      const key = trimmed.slice(0, eqIdx).trim()
      const value = trimmed.slice(eqIdx + 1).trim()
      if (!process.env[key]) {
        process.env[key] = value
      }
    }
  } catch {}
}

loadEnv()

export const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  apiKey: process.env.API_KEY || '',
  playwright: {
    headless: process.env.PLAYWRIGHT_HEADLESS !== 'false',
    timeout: parseInt(process.env.PLAYWRIGHT_TIMEOUT || '30000', 10),
  },
  deepseek: {
    email: process.env.DEEPSEEK_EMAIL || '',
    password: process.env.DEEPSEEK_PASSWORD || '',
  },
  qwen: {
    email: process.env.QWEN_EMAIL || '',
    password: process.env.QWEN_PASSWORD || '',
  },
  mimo: {
    serviceTokens: (process.env.MIMO_SERVICE_TOKENS || '').split(',').filter(Boolean),
    userIDs: (process.env.MIMO_USER_IDS || '').split(',').filter(Boolean),
    phs: (process.env.MIMO_XIAOMI_CHATBOT_PHS || '').split(',').filter(Boolean),
  },
  claude: {
    sessionKey: process.env.CLAUDE_SESSION_KEY || '',
    orgId: process.env.CLAUDE_ORG_ID || '',
  },
  zai: {
    apiKey: process.env.ZAI_API_KEY || '',
    jwtToken: process.env.ZAI_JWT_TOKEN || '',
    email: process.env.ZAI_EMAIL || '',
    password: process.env.ZAI_PASSWORD || '',
  },
  openhands: {
    apiKey: process.env.OPENHANDS_API_KEY || '',
    workspaceDir: process.env.WORKSPACE_DIR || '',
  },
}
