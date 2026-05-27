import type { Context } from 'hono'
import type { ModelProvider } from './base.ts'
import type { OpenAIRequest, ModelInfo } from '../types.ts'
import { newPage } from '../services/playwright.ts'
import { flattenMessages, createChunk, createNonStreamingResponse, encodeSSE, encodeDone } from '../utils/stream.ts'
import { extractToolCalls, formatToolsAsSystemPrompt, formatOpenAITools } from '../utils/tool-parser.ts'
import { generateProjectContext } from '../services/environment.ts'

const DEEPSEEK_ORIGIN = 'https://chat.deepseek.com'
const API_ENDPOINT = `${DEEPSEEK_ORIGIN}/api/v0/chat/completion`

let chatSessionId = ''
let parentMessageId: string | null = null
let cachedHeaders: Record<string, string> = {}
let headerExpiry = 0

const MODELS: ModelInfo[] = [
  { id: 'deepseek-v4-flash', object: 'model', created: 1700000000, owned_by: 'deepseek' },
  { id: 'deepseek-v4-flash-thinking', object: 'model', created: 1700000001, owned_by: 'deepseek' },
  { id: 'deepseek-v4-pro', object: 'model', created: 1700000002, owned_by: 'deepseek' },
  { id: 'deepseek-v4-pro-thinking', object: 'model', created: 1700000003, owned_by: 'deepseek' },
]

async function refreshHeaders(): Promise<Record<string, string>> {
  if (cachedHeaders && Date.now() < headerExpiry) return cachedHeaders

  const page = await newPage()
  try {
    await page.goto(DEEPSEEK_ORIGIN, { waitUntil: 'networkidle', timeout: 30000 })

    const headers: Record<string, string> = {}

    const requestPromise = page.waitForRequest(r =>
      r.url().includes('/api/v0/chat/completion'),
      { timeout: 15000 },
    ).catch(() => null)

    const chatInput = page.locator('#chat-input, textarea, [contenteditable="true"]')
    const visible = await chatInput.isVisible().catch(() => false)
    if (visible) {
      await chatInput.click()
      await page.keyboard.press('a')
    } else {
      await page.keyboard.press('a')
    }

    const req = await requestPromise
    if (req) {
      for (const [k, v] of Object.entries(req.headers())) {
        if (['x-ds-pow-response', 'x-hif-dliq', 'x-hif-leim', 'authorization', 'cookie'].includes(k)) {
          headers[k] = v
        }
      }
    }

    const cookies = await page.context().cookies()
    const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ')
    if (cookieStr) headers.cookie = cookieStr

    cachedHeaders = headers
    headerExpiry = Date.now() + 120_000
    return headers
  } finally {
    await page.close().catch(() => {})
  }
}

export const deepseekProvider: ModelProvider = {
  name: 'deepseek',

  enabled() {
    return true
  },

  models() {
    return MODELS
  },

  async chat(req: OpenAIRequest, c: Context) {
    const isStream = req.stream !== false
    const isThinking = req.model.includes('thinking')
    const modelType = req.model.includes('pro') ? 'expert' : null

    const systemPrompt = req.messages
      .filter(m => m.role === 'system')
      .map(m => typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(c => (c as { text?: string }).text ?? '').join('\n') : '')
      .join('\n')

    // Build tool-aware prompt
    const allTools = formatOpenAITools(req.tools)
    const toolInstructions = formatToolsAsSystemPrompt(allTools)
    const wsContext = generateProjectContext()

    const userMessages = req.messages.filter(m => m.role !== 'system')
    const prompt = flattenMessages(userMessages)

    const toolPrompt = allTools.length > 0
      ? `\n\nYou have access to these tools for file operations. Use <tool_call>{"name":"tool_name","arguments":{...}}</tool_call> format.\nExploration workflow: glob → grep → read → synthesize.\n${wsContext}`
      : ''

    const fullPrompt = [systemPrompt, toolInstructions, toolPrompt, prompt].filter(Boolean).join('\n\n')

    const headers = await refreshHeaders()
    const payload: Record<string, unknown> = {
      prompt: fullPrompt,
      model_type: modelType,
      thinking_enabled: isThinking,
      chat_session_id: chatSessionId || '',
      parent_message_id: parentMessageId,
      stream: isStream,
    }

    const resp = await fetch(API_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(payload),
    })

    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      return new Response(JSON.stringify({ error: `DeepSeek API error: ${resp.status}`, details: text }), { status: resp.status, headers: { 'Content-Type': 'application/json' } })
    }

    if (isStream && resp.body) {
      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let currentContent = ''
      let currentReasoning = ''
      let done = false

      c.header('Content-Type', 'text/event-stream')
      c.header('Cache-Control', 'no-cache')
      c.header('Connection', 'keep-alive')

      const stream = new ReadableStream({
        async pull(controller) {
          while (!done) {
            const { done: readerDone, value } = await reader.read()
            if (readerDone) { done = true; break }

            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() || ''

            for (const line of lines) {
              const trimmed = line.trim()
              if (!trimmed) continue
              try {
                const data = JSON.parse(trimmed)
                if (data.type === 'thinking') {
                  currentReasoning += data.content || ''
                  controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, { content: '', reasoning_content: currentReasoning }))))
                } else if (data.type === 'text') {
                  currentContent += data.content || ''
                  controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, { content: data.content || '' }))))
                }
              } catch {}
            }
          }

          const combined = currentContent + '\n' + buffer
          const toolCalls = extractToolCalls(combined)

          if (toolCalls.length > 0) {
            for (const tc of toolCalls) {
              controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, { content: null, tool_calls: [tc] }))))
            }
            controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, {}, 'tool_calls'))))
          } else {
            controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, {}, 'stop'))))
          }
          controller.enqueue(new TextEncoder().encode(encodeDone()))
          controller.close()
        },
      })

      return new Response(stream)
    }

    const text = await resp.text()
    let content = text
    try {
      const parsed = JSON.parse(text)
      content = parsed.content || parsed.text || text
    } catch {}

    const toolCalls = extractToolCalls(content)
    return c.json(createNonStreamingResponse(req.model, toolCalls.length ? null : content, toolCalls.length ? toolCalls : undefined))
  },
}
