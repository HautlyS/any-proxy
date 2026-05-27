import type { Context } from 'hono'
import type { ModelProvider } from './base.ts'
import type { OpenAIRequest, ModelInfo } from '../types.ts'
import { config } from '../config.ts'
import { flattenMessages, createChunk, createNonStreamingResponse, encodeSSE, encodeDone } from '../utils/stream.ts'
import { extractToolCalls, formatToolsAsSystemPrompt, formatOpenAITools } from '../utils/tool-parser.ts'
import { generateProjectContext } from '../services/environment.ts'

const MIMO_ORIGIN = 'https://aistudio.xiaomimimo.com'
const CHAT_ENDPOINT = `${MIMO_ORIGIN}/open-apis/bot/chat`
const CONFIG_ENDPOINT = `${MIMO_ORIGIN}/open-apis/bot/config`

let cachedModels: ModelInfo[] = []
let modelsExpiry = 0

function buildCookieAndPh(): { cookie: string; ph: string } {
  const tokens = config.mimo.serviceTokens
  const userIds = config.mimo.userIDs
  const phs = config.mimo.phs
  if (!tokens.length) return { cookie: '', ph: '' }

  const idx = Math.floor(Math.random() * tokens.length)
  const cookie = `serviceToken="${tokens[idx]}"; userId=${userIds[idx] || ''}; xiaomichatbot_ph="${phs[idx] || ''}"`
  const ph = phs[idx] || ''
  return { cookie, ph }
}

const DEFAULT_MIMO_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Origin': MIMO_ORIGIN,
  'Referer': `${MIMO_ORIGIN}/`,
}

async function fetchModels(): Promise<ModelInfo[]> {
  if (cachedModels.length && Date.now() < modelsExpiry) return cachedModels

  const { cookie } = buildCookieAndPh()
  if (!cookie) {
    cachedModels = [
      { id: 'mimo-v2.5', object: 'model', created: 1700000000, owned_by: 'mimo' },
      { id: 'mimo-v2.5-thinking', object: 'model', created: 1700000001, owned_by: 'mimo' },
      { id: 'mimo-pro', object: 'model', created: 1700000002, owned_by: 'mimo' },
      { id: 'mimo-pro-thinking', object: 'model', created: 1700000003, owned_by: 'mimo' },
    ]
    modelsExpiry = Date.now() + 30 * 60 * 1000
    return cachedModels
  }

  try {
    const resp = await fetch(CONFIG_ENDPOINT, {
      headers: { Cookie: cookie, ...DEFAULT_MIMO_HEADERS },
    })
    if (resp.ok) {
      const data = await resp.json() as { models?: { name: string }[] }
      if (data.models) {
        cachedModels = data.models.map((m: { name: string }, i: number) => ({
          id: `mimo-${m.name}`,
          object: 'model',
          created: 1700000000 + i,
          owned_by: 'mimo',
        }))
      }
    }
  } catch {}

  if (!cachedModels.length) {
    cachedModels = [
      { id: 'mimo-v2.5', object: 'model', created: 1700000000, owned_by: 'mimo' },
      { id: 'mimo-v2.5-thinking', object: 'model', created: 1700000001, owned_by: 'mimo' },
      { id: 'mimo-pro', object: 'model', created: 1700000002, owned_by: 'mimo' },
      { id: 'mimo-pro-thinking', object: 'model', created: 1700000003, owned_by: 'mimo' },
    ]
  }

  modelsExpiry = Date.now() + 30 * 60 * 1000
  return cachedModels
}

export const mimoProvider: ModelProvider = {
  name: 'mimo',

  enabled() {
    return config.mimo.serviceTokens.length > 0
  },

  models() {
    return fetchModels()
  },

  async chat(req: OpenAIRequest, c: Context) {
    const isStream = req.stream !== false
    const isThinking = req.model.includes('thinking')

    const { cookie, ph } = buildCookieAndPh()
    if (!cookie) {
      return c.json({ error: 'Mimo provider not configured. Set MIMO_SERVICE_TOKENS env vars.' }, 400)
    }

    const systemMsg = req.messages.find(m => m.role === 'system')
    const systemPrompt = systemMsg ? (typeof systemMsg.content === 'string' ? systemMsg.content : '') : ''

    const userMessages = req.messages.filter(m => m.role !== 'system')
    let prompt = userMessages.map(m => {
      const role = m.role === 'user' ? 'User' : 'Assistant'
      return `${role}: ${typeof m.content === 'string' ? m.content : ''}`
    }).join('\n\n')

    // Inject tool context and environment info
    const allTools = formatOpenAITools(req.tools)
    const toolInstructions = formatToolsAsSystemPrompt(allTools)
    const wsContext = generateProjectContext()
    const toolPrompt = allTools.length > 0
      ? `\n\nUse <tool_call>{"name":"tool_name","arguments":{...}}</tool_call> to call tools.\n${wsContext}`
      : ''
    prompt += toolInstructions + toolPrompt

    const modelName = req.model.startsWith('mimo-') ? req.model.slice(5) : req.model

    const payload: Record<string, unknown> = {
      prompt,
      system_prompt: systemPrompt,
      model: modelName,
      stream: isStream,
      thinking_enabled: isThinking,
    }

    const resp = await fetch(`${CHAT_ENDPOINT}?xiaomichatbot_ph=${ph}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookie,
        ...DEFAULT_MIMO_HEADERS,
      },
      body: JSON.stringify(payload),
    })

    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      return new Response(JSON.stringify({ error: `Mimo API error: ${resp.status}`, details: text }), { status: resp.status, headers: { 'Content-Type': 'application/json' } })
    }

    if (isStream && resp.body) {
      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let fullContent = ''

      c.header('Content-Type', 'text/event-stream')
      c.header('Cache-Control', 'no-cache')
      c.header('Connection', 'keep-alive')

      const stream = new ReadableStream({
        async pull(controller) {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break

            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() || ''

            for (const line of lines) {
              const trimmed = line.trim()
              if (!trimmed || !trimmed.startsWith('data:')) continue

              const json = trimmed.slice(5).trim()
              if (json === '[DONE]') {
                controller.enqueue(new TextEncoder().encode(encodeDone()))
                continue
              }

              try {
                const data = JSON.parse(json)
                const content = data.content ?? data.text ?? ''
                if (content) {
                  fullContent += content
                  controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, { content }))))
                }
                const finishReason = data.finish_reason ?? data.stop_reason ?? null
                if (finishReason) {
                  controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, {}, finishReason))))
                  controller.enqueue(new TextEncoder().encode(encodeDone()))
                }
              } catch {}
            }
          }

          // Check for tool calls in full content
          if (fullContent) {
            const toolCalls = extractToolCalls(fullContent)
            if (toolCalls.length > 0) {
              for (const tc of toolCalls) {
                controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, { content: null, tool_calls: [tc] }))))
              }
              controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, {}, 'tool_calls'))))
            }
          }

          controller.enqueue(new TextEncoder().encode(encodeDone()))
          controller.close()
        },
      })

      return new Response(stream)
    }

    const text = await resp.text()
    try {
      const data = JSON.parse(text)
      const content = data.content ?? data.text ?? data.choices?.[0]?.message?.content ?? text
      const toolCalls = extractToolCalls(content)
      return c.json(createNonStreamingResponse(req.model, toolCalls.length ? null : String(content), toolCalls.length ? toolCalls : undefined))
    } catch {
      return c.json(createNonStreamingResponse(req.model, text))
    }
  },
}
