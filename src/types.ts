export interface OpenAIRequest {
  model: string
  messages: Message[]
  stream?: boolean
  temperature?: number
  top_p?: number
  max_tokens?: number
  tools?: ToolDef[]
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } }
  stop?: string | string[]
  user?: string
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | ContentPart[]
  name?: string
  tool_calls?: ToolCall[]
  tool_call_id?: string
}

export interface ContentPart {
  type: 'text' | 'image_url'
  text?: string
  image_url?: { url: string; detail?: 'auto' | 'low' | 'high' }
}

export interface ToolDef {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

export interface ToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface ModelInfo {
  id: string
  object: string
  created: number
  owned_by: string
  context_length?: number
}

export interface StreamingChunk {
  id: string
  object: string
  created: number
  model: string
  choices: {
    index: number
    delta: {
      role?: string
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: ToolCall[]
    }
    finish_reason: string | null
  }[]
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}

export interface ChatResponse {
  id: string
  object: string
  created: number
  model: string
  choices: {
    index: number
    message: {
      role: string
      content: string | null
      reasoning_content?: string | null
      tool_calls?: ToolCall[]
    }
    finish_reason: string | null
  }[]
  usage: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
}
