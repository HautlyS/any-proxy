import type { Context } from 'hono'
import type { ModelProvider } from './base.ts'
import type { OpenAIRequest, ModelInfo, ToolCall } from '../types.ts'
import { config } from '../config.ts'
import { createChunk, createNonStreamingResponse, encodeSSE, encodeDone } from '../utils/stream.ts'
import { extractToolCalls, formatToolsAsSystemPrompt, formatOpenAITools } from '../utils/tool-parser.ts'
import { generateProjectContext } from '../services/environment.ts'

const ZAI_OFFICIAL_ENDPOINT = 'https://api.z.ai/api/paas/v4/chat/completions'
const ZAI_WEB_ORIGIN = 'https://chat.z.ai'
const ZAI_WEB_ENDPOINT = `${ZAI_WEB_ORIGIN}/api/v2/chat/completions`

const MODELS: ModelInfo[] = [
  { id: 'glm-5', object: 'model', created: 1700000000, owned_by: 'zhipu' },
  { id: 'glm-5-thinking', object: 'model', created: 1700000001, owned_by: 'zhipu' },
  { id: 'glm-4.7', object: 'model', created: 1700000002, owned_by: 'zhipu' },
  { id: 'glm-4.7-thinking', object: 'model', created: 1700000003, owned_by: 'zhipu' },
  { id: 'glm-4.6', object: 'model', created: 1700000004, owned_by: 'zhipu' },
  { id: 'glm-4.5', object: 'model', created: 1700000005, owned_by: 'zhipu' },
  { id: 'glm-4.5-flash', object: 'model', created: 1700000006, owned_by: 'zhipu' },
]

function resolveModelName(model: string): string {
  return model
    .replace(/^glm-/i, 'glm-')
    .replace(/-thinking$/i, '')
    .replace(/-search$/i, '')
}

async function officialChat(req: OpenAIRequest): Promise<Response> {
  const isThinking = req.model.includes('thinking')
  const modelName = resolveModelName(req.model)
  const allTools = formatOpenAITools(req.tools)

  const payload: Record<string, unknown> = {
    model: modelName,
    messages: req.messages.map(m => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : '',
    })),
    stream: req.stream !== false,
    tools: allTools,
    extra_body: {
      enable_reasoning: isThinking,
    },
  }

  return await fetch(ZAI_OFFICIAL_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.zai.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

async function webChat(req: OpenAIRequest): Promise<Response> {
  const isThinking = req.model.includes('thinking')
  const modelName = resolveModelName(req.model)

  const cookies = config.zai.jwtToken ? `token=${config.zai.jwtToken}` : ''

  const prompt = req.messages.map(m => {
    const role = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : 'System'
    return `${role}: ${typeof m.content === 'string' ? m.content : ''}`
  }).join('\n')

  const allTools = formatOpenAITools(req.tools)
  const toolInstructions = formatToolsAsSystemPrompt(allTools)
  const wsContext = generateProjectContext()
  const toolPrompt = allTools.length > 0
    ? `\n\nUse <tool_call>{"name":"tool_name","arguments":{...}}</tool_call> to call tools.\n${wsContext}`
    : ''

  const fullPrompt = [prompt, toolInstructions, toolPrompt].filter(Boolean).join('\n\n')

  const payload: Record<string, unknown> = {
    model: modelName,
    prompt: fullPrompt,
    stream: req.stream !== false,
    feature_config: {
      thinking_enabled: isThinking,
    },
  }

  return await fetch(ZAI_WEB_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookies,
      Origin: ZAI_WEB_ORIGIN,
      Referer: `${ZAI_WEB_ORIGIN}/`,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    },
    body: JSON.stringify(payload),
  })
}

export const zaiProvider: ModelProvider = {
  name: 'zai',

  enabled() {
    return !!(config.zai.apiKey || config.zai.jwtToken)
  },

  models() {
    return MODELS
  },

  async chat(req: OpenAIRequest, c: Context) {
    const isStream = req.stream !== false
    const useOfficial = !!config.zai.apiKey

    const resp = useOfficial ? await officialChat(req) : await webChat(req)

    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      return new Response(JSON.stringify({ error: `Z.ai API error: ${resp.status}`, details: text.slice(0, 500) }), { status: resp.status, headers: { 'Content-Type': 'application/json' } })
    }

    if (isStream && resp.body) {
      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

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
                const data = JSON.parse(json) as {
                  choices?: { delta?: { content?: string; reasoning_content?: string }; finish_reason?: string }[]
                }
                const choice = data.choices?.[0]
                if (!choice) continue

                const delta = choice.delta || {}
                const chunk = createChunk(req.model, {
                  content: delta.content ?? null,
                  reasoning_content: delta.reasoning_content ?? null,
                }, choice.finish_reason ?? null)
                controller.enqueue(new TextEncoder().encode(encodeSSE(chunk)))
              } catch {}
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
      const data = JSON.parse(text) as {
        choices?: { message?: { content?: string; tool_calls?: ToolCall[] } }[]
      }
      const msg = data.choices?.[0]?.message
      const content = msg?.content || ''
      const toolCalls = msg?.tool_calls || extractToolCalls(content)
      return c.json(createNonStreamingResponse(req.model, toolCalls.length ? null : content, toolCalls.length ? toolCalls : undefined))
    } catch {
      return c.json(createNonStreamingResponse(req.model, text))
    }
  },
}
