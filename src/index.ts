import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { serve } from '@hono/node-server'
import { config } from './config.ts'
import { proxyRouter } from './routes/proxy.ts'
import { registerProvider } from './providers/registry.ts'
import { deepseekProvider } from './providers/deepseek.ts'
import { qwenProvider } from './providers/qwen.ts'
import { mimoProvider } from './providers/mimo.ts'
import { claudeProvider } from './providers/claude.ts'
import { zaiProvider } from './providers/zai.ts'
import { openhandsProvider } from './providers/openhands.ts'

registerProvider('openhands-', openhandsProvider)
registerProvider('deepseek-', deepseekProvider)
registerProvider('ds-', deepseekProvider)
registerProvider('qwen-', qwenProvider)
registerProvider('qwq-', qwenProvider)
registerProvider('mimo-', mimoProvider)
registerProvider('claude-', claudeProvider)
registerProvider('glm-', zaiProvider)
registerProvider('zai-', zaiProvider)

const app = new Hono()

app.use('/*', cors({
  origin: '*',
  allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-Session-API-Key', 'Cookie'],
  allowMethods: ['GET', 'POST', 'OPTIONS', 'PUT', 'DELETE'],
}))

app.route('/', proxyRouter)

serve({
  fetch: app.fetch,
  port: config.port,
}, (info) => {
  console.log(`
╔══════════════════════════════════════════════════════╗
║          Universal Proxy - OpenAI Compatible API     ║
╠══════════════════════════════════════════════════════╣
║  Endpoints:                                          ║
║    GET  /health                                      ║
║    GET  /v1/models                                   ║
║    POST /v1/chat/completions                         ║
╠══════════════════════════════════════════════════════╣
║  Providers:                                          ║
║    deepseek-*  → DeepSeek (chat.deepseek.com)        ║
║    qwen-*      → Qwen (chat.qwen.ai)                 ║
║    mimo-*      → Xiaomi Mimo (aistudio.xiaomimimo.com)║
║    claude-*    → Claude.ai                           ║
║    glm-*       → Z.ai / Zhipu (chat.z.ai)           ║
║    openhands-* → OpenHands (app.all-hands.dev)       ║
╠══════════════════════════════════════════════════════╣
║  ✓ Also supports / separator format:                 ║
║    litellm_proxy/deepseek-v4-flash                   ║
║    openhands/claude-sonnet-4                         ║
║    litellm_proxy/glm-5                               ║
╠══════════════════════════════════════════════════════╣
║  Listening on: http://localhost:${info.port}                  ║
╚══════════════════════════════════════════════════════╝
  `)
})
