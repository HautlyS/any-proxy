import type { Context } from 'hono'
import type { ModelProvider } from './base.ts'
import type { OpenAIRequest, ModelInfo } from '../types.ts'
import { config } from '../config.ts'
import { createChunk, createNonStreamingResponse, encodeSSE, encodeDone } from '../utils/stream.ts'

const CLAUDE_ORIGIN = 'https://claude.ai'
const CLAUDE_API = `${CLAUDE_ORIGIN}/api`

const MODELS: ModelInfo[] = [
  { id: 'claude-sonnet-4', object: 'model', created: 1700000000, owned_by: 'anthropic' },
  { id: 'claude-sonnet-4-thinking', object: 'model', created: 1700000001, owned_by: 'anthropic' },
  { id: 'claude-haiku-3.5', object: 'model', created: 1700000002, owned_by: 'anthropic' },
  { id: 'claude-opus-4', object: 'model', created: 1700000003, owned_by: 'anthropic' },
]

let currentConvId: string | null = null

function getHeaders(): Record<string, string> {
  return {
    Cookie: `sessionKey=${config.claude.sessionKey}`,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Content-Type': 'application/json',
    Origin: CLAUDE_ORIGIN,
    Referer: `${CLAUDE_ORIGIN}/`,
  }
}

async function createConversation(orgId: string): Promise<string | null> {
  try {
    const resp = await fetch(`${CLAUDE_API}/organizations/${orgId}/chat_conversations`, {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({ name: 'Universal Proxy Chat', uuid: crypto.randomUUID() }),
    })
    if (resp.ok) {
      const data = await resp.json() as { uuid: string }
      return data.uuid
    }
    const text = await resp.text().catch(() => '')
    console.error(`[claude] createConversation failed: ${resp.status}`, text.slice(0, 200))
  } catch (err) {
    console.error('[claude] createConversation error:', err)
  }
  return null
}

async function sendMessage(orgId: string, convId: string, prompt: string) {
  const body: Record<string, unknown> = {
    prompt,
    attachments: [],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }

  return await fetch(
    `${CLAUDE_API}/organizations/${orgId}/chat_conversations/${convId}/completion`,
    { method: 'POST', headers: getHeaders(), body: JSON.stringify(body) },
  )
}

export const claudeProvider: ModelProvider = {
  name: 'claude',

  enabled() {
    return !!(config.claude.sessionKey && config.claude.orgId)
  },

  models() {
    return MODELS
  },

  async chat(req: OpenAIRequest, c: Context) {
    const isStream = req.stream !== false
    const orgId = config.claude.orgId

    const prompt = req.messages.map(m => {
      const role = m.role === 'user' ? 'Human' : m.role === 'assistant' ? 'Assistant' : 'System'
      const content = typeof m.content === 'string' ? m.content : ''
      return `${role}: ${content}`
    }).join('\n\n') + '\n\nAssistant:'

    if (!currentConvId) {
      currentConvId = await createConversation(orgId)
      if (!currentConvId) {
        return c.json({ error: 'Failed to create Claude conversation. Verify CLAUDE_SESSION_KEY and CLAUDE_ORG_ID.' }, 500)
      }
    }

    const resp = await sendMessage(orgId, currentConvId, prompt)

    if (!resp.ok) {
      if (resp.status === 404) {
        currentConvId = null
      }
      const text = await resp.text().catch(() => '')
      return new Response(JSON.stringify({ error: `Claude API error: ${resp.status}`, details: text.slice(0, 500) }), { status: resp.status, headers: { 'Content-Type': 'application/json' } })
    }

    if (isStream && resp.body) {
      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let currentContent = ''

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
              if (!trimmed) continue

              if (trimmed.startsWith('data:')) {
                const json = trimmed.slice(5).trim()
                if (json === '[DONE]') continue
                try {
                  const data = JSON.parse(json) as {
                    type?: string; content?: string; stop_reason?: string
                    message?: { content: { text: string }[] }
                  }

                  if (data.type === 'content_block_delta' && data.content) {
                    currentContent += data.content
                    controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, { content: data.content }))))
                  } else if (data.type === 'message_stop' || data.stop_reason) {
                    controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, {}, data.stop_reason || 'stop'))))
                    controller.enqueue(new TextEncoder().encode(encodeDone()))
                  }
                } catch {}
              }
            }
          }
          controller.enqueue(new TextEncoder().encode(encodeSSE(createChunk(req.model, {}, 'stop'))))
          controller.enqueue(new TextEncoder().encode(encodeDone()))
          controller.close()
        },
      })

      return new Response(stream)
    }

    const text = await resp.text()
    try {
      const data = JSON.parse(text) as { message?: { content: { text: string }[] } }
      const content = data.message?.content?.map(c => c.text).join('') || text
      return c.json(createNonStreamingResponse(req.model, content))
    } catch {
      return c.json(createNonStreamingResponse(req.model, text))
    }
  },
}
