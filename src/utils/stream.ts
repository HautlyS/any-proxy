import type { StreamingChunk, ChatResponse, ToolCall } from '../types.ts'

let requestCounter = 0

function generateId(prefix = 'chatcmpl'): string {
  return `${prefix}-${Date.now()}-${++requestCounter}`
}

export function createChunk(
  model: string,
  delta: StreamingChunk['choices'][0]['delta'],
  finishReason: string | null = null,
  index = 0,
): StreamingChunk {
  return {
    id: generateId(),
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index, delta, finish_reason: finishReason }],
  }
}

export function createNonStreamingResponse(
  model: string,
  content: string | null,
  toolCalls?: ToolCall[],
  reasoningContent?: string | null,
): ChatResponse {
  return {
    id: generateId(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content,
        reasoning_content: reasoningContent,
        tool_calls: toolCalls,
      },
      finish_reason: toolCalls?.length ? 'tool_calls' : 'stop',
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

export function encodeSSE(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

export function encodeDone(): string {
  return 'data: [DONE]\n\n'
}

export function flattenMessages(messages: { role: string; content: string | null | { type: string; text?: string }[] }[]): string {
  return messages.map(m => {
    if (m.role === 'system') return `System: ${m.content}`
    if (Array.isArray(m.content)) {
      return `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.map(c => (c as { text?: string }).text || '').join('\n')}`
    }
    return `${m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : 'System'}: ${m.content}`
  }).join('\n\n')
}
