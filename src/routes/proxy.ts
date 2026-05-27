import { Hono } from 'hono'
import type { Context } from 'hono'
import { authMiddleware } from '../middleware/auth.ts'
import { getProvider, buildModelIndex, getAllModels } from '../providers/registry.ts'
import type { OpenAIRequest } from '../types.ts'

export const proxyRouter = new Hono()

proxyRouter.use('/*', authMiddleware)

proxyRouter.get('/health', (c: Context) => {
  return c.json({
    status: 'ok',
    providers: ['deepseek', 'qwen', 'mimo', 'claude', 'zai', 'openhands'],
    endpoints: ['/v1/models', '/v1/chat/completions'],
    model_format: 'prefix-model or provider/model',
  })
})

proxyRouter.get('/v1/models', async (c: Context) => {
  await buildModelIndex()
  const models = getAllModels()
  return c.json({
    object: 'list',
    data: models.map(m => ({
      id: m.id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: m.provider,
    })),
  })
})

proxyRouter.post('/v1/chat/completions', async (c: Context) => {
  const req = await c.req.json() as OpenAIRequest

  // Log incoming request for debugging
  console.log(`[proxy] POST /v1/chat/completions model="${req.model}" stream=${req.stream !== false} messages=${req.messages?.length ?? 0}`)

  if (!req.model) {
    return c.json({ error: 'model is required' }, 400)
  }
  if (!req.messages?.length) {
    return c.json({ error: 'messages is required' }, 400)
  }

  const provider = getProvider(req.model)
  if (!provider) {
    const availableModels = getAllModels().map(m => m.id).join(', ')
    return c.json({
      error: `No provider found for model '${req.model}'.`,
      hint: 'Model prefix not recognized. Available models: ' + availableModels.slice(0, 200),
      providers: ['deepseek-', 'ds-', 'qwen-', 'qwq-', 'mimo-', 'claude-', 'glm-', 'zai-', 'openhands-'],
      format: 'litellm_proxy/MODEL_NAME or PREFIX-MODEL_NAME',
    }, 400)
  }

  try {
    const result = await provider.chat(req, c)
    console.log(`[proxy] ${provider.name} response: 200`)
    return result
  } catch (err) {
    const msg = (err as Error).message
    console.error(`[proxy] ${provider.name} error:`, msg.slice(0, 200))
    return c.json({ error: `Provider '${provider.name}' error: ${msg}` }, 502)
  }
})

// LiteLLM-compatible health endpoint
proxyRouter.get('/health/readiness', (c: Context) => c.json({ status: 'ok' }))
proxyRouter.get('/health/liveness', (c: Context) => c.json({ status: 'ok' }))

// Model routing info
proxyRouter.get('/models', async (c: Context) => {
  await buildModelIndex()
  const models = getAllModels()
  return c.json({
    object: 'list',
    data: models.map(m => ({
      id: m.id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: m.provider,
    })),
  })
})
