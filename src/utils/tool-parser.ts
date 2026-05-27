import type { ToolCall, ToolDef, OpenAIRequest } from '../types.ts'
import { robustParseJSON } from './json.ts'

// ─── Tool definitions as OpenAI-format tool definitions ───────────
// These are the native opencode tools that models can call.

export type ToolName = 'read' | 'write' | 'edit' | 'glob' | 'grep' | 'bash' | 'task' | 'web_fetch' | 'web_search' | 'question'

export const OPENCODE_TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read the contents of a file from the filesystem. Use offset and limit to read specific line ranges.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Absolute path to the file to read' },
          offset: { type: 'number', description: 'Line number to start reading from (1-indexed)', default: 1 },
          limit: { type: 'number', description: 'Maximum number of lines to read (default 2000)', default: 2000 },
        },
        required: ['filePath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Find files by glob pattern matching. Use this instead of ls/find for listing directory contents.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match (e.g. "**/*.ts", "src/**/*", "*")' },
          path: { type: 'string', description: 'Directory to search in (default: workspace root)', default: '.' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search file contents using regular expressions. Use this instead of grep/rg commands.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for' },
          path: { type: 'string', description: 'Directory to search in (default: workspace root)', default: '.' },
          include: { type: 'string', description: 'File pattern to filter (e.g. "*.ts", "*.{js,ts}")' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Write content to a file on the filesystem (overwrites existing files).',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Absolute path to the file to write' },
          content: { type: 'string', description: 'Full content to write to the file' },
        },
        required: ['filePath', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description: 'Perform exact string replacement in a file. Use this instead of sed.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Absolute path to the file to edit' },
          oldString: { type: 'string', description: 'The exact text to find and replace' },
          newString: { type: 'string', description: 'The replacement text' },
        },
        required: ['filePath', 'oldString', 'newString'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Execute a bash command. Only use for builds, installs, git, compilation — NOT for file operations.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The shell command to execute' },
          description: { type: 'string', description: 'Short description of what this command does' },
          timeout: { type: 'number', description: 'Timeout in milliseconds (default 30000)', default: 30000 },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'task',
      description: 'Launch a sub-agent for complex multistep tasks that can work autonomously.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'Brief description of the task' },
          prompt: { type: 'string', description: 'Detailed instructions for the sub-agent' },
          subagent_type: { type: 'string', enum: ['explore', 'general'], description: 'Type of sub-agent to use' },
        },
        required: ['description', 'prompt'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch content from a URL. Useful for reading documentation, APIs, or web content.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to fetch content from' },
          format: { type: 'string', enum: ['markdown', 'text', 'html'], description: 'Output format (default: markdown)' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'question',
      description: 'Ask the user a question when you need clarification or a decision.',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string', description: 'The question text' },
                header: { type: 'string', description: 'Short label for the question' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', description: 'Option label' },
                      description: { type: 'string', description: 'Option description' },
                    },
                  },
                },
              },
            },
          },
        },
        required: ['questions'],
      },
    },
  },
]

// ─── Tool call extraction (from model output text) ────────────────

const TOOL_CALL_XML_RE = /<tool_call>(.*?)<\/tool_call>/gs

const FUNC_CALL_RE = /<function_calls>\s*(<invoke\s+name="[^"]+"[\s\S]*?<\/invoke>\s*)+<\/function_calls>/gi
const INVOKE_RE = /<invoke\s+name="([^"]+)"([\s\S]*?)<\/invoke>/gi
const PARAM_RE = /<parameter\s+name="([^"]+)"(?:[^>]*>)([\s\S]*?)<\/parameter>/gi

const JSON_TOOL_CALL_RE = /\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*\{[\s\S]*?\}\s*\}/g

const MINIMAX_TOOL_CALL_RE = /<minimax:tool_call>\s*<invoke\s+name="([^"]+)"([\s\S]*?)<\/invoke>\s*<\/minimax:tool_call>/gi

let callIdCounter = 0
function nextCallId(): string {
  return `call_${Date.now()}_${++callIdCounter}`
}

export function extractToolCalls(text: string): ToolCall[] {
  const calls: ToolCall[] = []
  if (!text) return calls

  // 1. Try <tool_call> JSON format (opencode native)
  let match: RegExpExecArray | null
  const tcRe = new RegExp(TOOL_CALL_XML_RE)
  while ((match = tcRe.exec(text)) !== null) {
    const parsed = robustParseJSON(match[1]) as Record<string, unknown> | null
    if (parsed && typeof parsed.name === 'string') {
      calls.push({
        id: nextCallId(),
        type: 'function',
        function: {
          name: parsed.name,
          arguments: typeof parsed.arguments === 'string'
            ? parsed.arguments
            : JSON.stringify(parsed.arguments ?? {}),
        },
      })
    }
  }
  if (calls.length > 0) return calls

  // 2. Try <function_calls> format (Claude/HuggingFace style)
  const fcRe = new RegExp(FUNC_CALL_RE)
  while ((match = fcRe.exec(text)) !== null) {
    let invokeMatch: RegExpExecArray | null
    const invokeRe = new RegExp(INVOKE_RE)
    while ((invokeMatch = invokeRe.exec(match[0])) !== null) {
      const name = invokeMatch[1]
      const paramsBlock = invokeMatch[2]
      const params: Record<string, string> = {}
      let pm: RegExpExecArray | null
      const paramRe = new RegExp(PARAM_RE)
      while ((pm = paramRe.exec(paramsBlock)) !== null) {
        params[pm[1]] = pm[2].trim()
      }
      if (Object.keys(params).length > 0) {
        calls.push({
          id: nextCallId(),
          type: 'function',
          function: { name, arguments: JSON.stringify(params) },
        })
      }
    }
  }
  if (calls.length > 0) return calls

  // 3. Try JSON tool call format: {"name": "...", "arguments": {...}}
  const jsonRe = new RegExp(JSON_TOOL_CALL_RE)
  while ((match = jsonRe.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[0])
      if (parsed.name && parsed.arguments) {
        calls.push({
          id: nextCallId(),
          type: 'function',
          function: {
            name: parsed.name,
            arguments: typeof parsed.arguments === 'string'
              ? parsed.arguments
              : JSON.stringify(parsed.arguments),
          },
        })
      }
    } catch {}
  }

  return calls
}

// ─── MiniMax XML tool call extraction ──────────────────────────────

export function extractMiniMaxToolCalls(text: string): { clean: string; calls: ToolCall[] } {
  const calls: ToolCall[] = []
  const re = new RegExp(MINIMAX_TOOL_CALL_RE)
  const clean = text.replace(re, (_match, name: string, paramsBlock: string) => {
    const params: Record<string, string> = {}
    let pm: RegExpExecArray | null
    const paramRe = new RegExp(PARAM_RE)
    while ((pm = paramRe.exec(paramsBlock)) !== null) {
      params[pm[1]] = pm[2].trim()
    }
    if (Object.keys(params).length > 0) {
      calls.push({
        id: nextCallId(),
        type: 'function',
        function: { name, arguments: JSON.stringify(params) },
      })
    }
    return ''
  })
  return { clean, calls }
}

// ─── Format tools as system prompt text ────────────────────────────

export function formatToolsAsSystemPrompt(tools: ToolDef[]): string {
  if (!tools?.length) return ''
  const parts = tools.map(t => {
    const fn = t.function
    const params = fn.parameters
    let paramStr = ''
    if (params && typeof params.properties === 'object') {
      const props = params.properties as Record<string, unknown>
      const required = (params.required as string[]) || []
      paramStr = Object.entries(props)
        .map(([name, def]) => {
          const d = def as Record<string, unknown>
          const type = d.type || 'string'
          const desc = d.description ? `: ${d.description}` : ''
          const req = required.includes(name) ? ' (required)' : ''
          return `    - ${name} (${type})${req}${desc}`
        })
        .join('\n')
    }
    const desc = fn.description ? ` - ${fn.description}` : ''
    return `  ${fn.name}${desc}\n${paramStr}`
  })
  return `\n\nYou have access to the following tools. Use the format <tool_call>{"name":"tool_name","arguments":{"arg1":"val1"}}</tool_call> to call them:\n${parts.join('\n')}`
}

// ─── Format tools as OpenAI tool_choice format ────────────────────

export function formatOpenAITools(tools?: ToolDef[]): ToolDef[] {
  if (tools && tools.length > 0) return tools
  return OPENCODE_TOOLS
}

export function makeToolChoice(choice?: OpenAIRequest['tool_choice']): string | Record<string, unknown> | undefined {
  if (choice === 'none') return 'none'
  if (choice === 'required' || choice === 'auto') return undefined
  if (typeof choice === 'object' && 'function' in choice) return { type: 'function', function: choice.function }
  return undefined
}

// ─── Tool name mapping ─────────────────────────────────────────────
// Maps model-specific action names to opencode tool names.

export const TOOL_ACTION_MAP: Record<string, ToolName> = {
  TerminalAction: 'bash',
  BashAction: 'bash',
  FileWriteAction: 'write',
  FileReadAction: 'read',
  EditAction: 'edit',
  BrowseAction: 'web_fetch',
  IPythonRunCellAction: 'bash',
  read: 'read',
  write: 'write',
  edit: 'edit',
  glob: 'glob',
  grep: 'grep',
  bash: 'bash',
  task: 'task',
  web_fetch: 'web_fetch',
  web_search: 'web_search',
  question: 'question',
}

export function mapActionToTool(actionKind: string): ToolName | undefined {
  return TOOL_ACTION_MAP[actionKind]
}
