import type { Context } from 'hono'
import type { ModelProvider } from './base.ts'
import type { OpenAIRequest, ModelInfo } from '../types.ts'
import { newPage } from '../services/playwright.ts'
import { flattenMessages, createChunk, createNonStreamingResponse, encodeSSE, encodeDone } from '../utils/stream.ts'
import { extractToolCalls, formatToolsAsSystemPrompt, formatOpenAITools } from '../utils/tool-parser.ts'
import { generateProjectContext } from '../services/environment.ts'

const QWEN_ORIGIN = 'https://chat.qwen.ai'
const API_ENDPOINT = `${QWEN_ORIGIN}/api/v2/chat/completions`

let parentId: string | null = null
let cachedHeaders: Record<string, string> = {}
let headerExpiry = 0
let requestQueue = Promise.resolve(null as unknown as Response)

const MODELS: ModelInfo[] = [
  { id: 'qwen-max', object: 'model', created: 1700000000, owned_by: 'qwen' },
  { id: 'qwen-plus', object: 'model', created: 1700000001, owned_by: 'qwen' },
  { id: 'qwen-turbo', object: 'model', created: 1700000002, owned_by: 'qwen' },
  { id: 'qwen2.5-max', object: 'model', created: 1700000003, owned_by: 'qwen' },
  { id: 'qwen-coder', object: 'model', created: 1700000004, owned_by: 'qwen' },
  { id: 'qwq-plus', object: 'model', created: 1700000005, owned_by: 'qwen' },
  { id: 'qwq-max', object: 'model', created: 1700000006, owned_by: 'qwen' },
]

async function refreshHeaders(): Promise<Record<string, string>> {
  if (cachedHeaders && Date.now() < headerExpiry) return cachedHeaders

  const page = await newPage()
  try {
    await page.goto(QWEN_ORIGIN, { waitUntil: 'networkidle', timeout: 30000 })

    const headers: Record<string, string> = {}
    const requestPromise = page.waitForRequest(r =>
      r.url().includes('/api/v2/chat/completions'),
      { timeout: 15000 },
    ).catch(() => null)

    const input = page.locator('textarea, #chat-input, [contenteditable="true"], .chat-input')
    if (await input.isVisible().catch(() => false)) {
      await input.fill('test')
      await page.keyboard.press('Enter')
    }

    const req = await requestPromise
    if (req) {
      for (const [k, v] of Object.entries(req.headers())) {
        if (['bx-ua', 'bx-umidtoken', 'bx-v', 'authorization', 'cookie', 'x-requested-with'].includes(k)) {
          headers[k] = v
        }
      }
    }

    const cookies = await page.context().cookies()
    const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ')
    if (cookieStr) headers.cookie = cookieStr

    headers['Content-Type'] = 'application/json'

    cachedHeaders = headers
    headerExpiry = Date.now() + 120_000
    return headers
  } finally {
    await page.close().catch(() => {})
  }
}

export const qwenProvider: ModelProvider = {
  name: 'qwen',

  enabled() {
    return true
  },

  models() {
    return MODELS
  },

  async chat(req: OpenAIRequest, c: Context) {
    const isStream = req.stream !== false
    const isThinking = req.model.includes('qwq') || req.model.includes('thinking')

    const headers = await refreshHeaders()

    // Inject tool context and environment info into messages
    const allTools = formatOpenAITools(req.tools)
    const toolPrompt = allTools.length > 0
      ? `\n\nYou have access to tools. Use <tool_call>{"name":"tool_name","arguments":{...}}</tool_call> to call them.\n${generateProjectContext()}`
      : ''

    let messages = req.messages
    if (toolPrompt) {
      const lastUserMsg = [...messages].reverse().find(m => m.role === 'user')
      if (lastUserMsg && typeof lastUserMsg.content === 'string') {
        lastUserMsg.content += toolPrompt
      }
    }

    const payload: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: isStream,
      parent_id: parentId,
      feature_config: {
        thinking_enabled: isThinking,
      },
    }

    requestQueue = requestQueue.then(() =>
      fetch(API_ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      })
    )
    const resp = await requestQueue

    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      return new Response(JSON.stringify({ error: `Qwen API error: ${resp.status}`, details: text }), { status: resp.status, headers: { 'Content-Type': 'application/json' } })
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
                const data = JSON.parse(json)
                const choice = data.choices?.[0]
                if (!choice) continue

                const delta = choice.delta || {}
                const chunk = createChunk(req.model, {
                  content: delta.content ?? null,
                  reasoning_content: delta.reasoning_content ?? null,
                }, choice.finish_reason ?? null)

                controller.enqueue(new TextEncoder().encode(encodeSSE(chunk)))

                if (choice.finish_reason === 'stop' && data.id) {
                  parentId = data.id
                }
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
      const data = JSON.parse(text)
      const content = data.choices?.[0]?.message?.content || ''
      const toolCalls = extractToolCalls(content)
      return c.json(createNonStreamingResponse(req.model, toolCalls.length ? null : content, toolCalls.length ? toolCalls : undefined))
    } catch {
      return c.json(createNonStreamingResponse(req.model, text))
    }
  },
}
