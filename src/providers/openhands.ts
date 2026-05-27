import type { Context } from 'hono'
import type { ModelProvider } from './base.ts'
import type { OpenAIRequest, ModelInfo, ToolCall, ToolDef } from '../types.ts'
import { config } from '../config.ts'
import { createChunk, encodeSSE, encodeDone } from '../utils/stream.ts'
import { getWorkspaceDir, detectProject, generateProjectContext } from '../services/environment.ts'
import { OPENCODE_TOOLS, extractMiniMaxToolCalls, mapActionToTool, formatOpenAITools } from '../utils/tool-parser.ts'
import { existsSync } from 'node:fs'

const APP_SERVER = 'https://app.all-hands.dev'
const API_BASE = `${APP_SERVER}/api/v1`
const POLL_INTERVAL = 200
const START_TASK_TIMEOUT = 15_000
const EXECUTION_TIMEOUT = 1_800_000
const CONV_TTL = 3_600_000
const SSE_HEARTBEAT = 10_000

const MODELS: ModelInfo[] = [
  { id: 'openhands-minimax-m2.7', object: 'model', created: 1700000000, owned_by: 'openhands' },
]

// ─── Session management ───────────────────────────────────────────

interface Session {
  conversationId: string
  seenEventIds: Set<string>
  createdAt: number
  model: string
  sessionId: string
}

const sessions = new Map<string, Session>()

setInterval(() => {
  const now = Date.now()
  for (const [key, s] of sessions) {
    if (now - s.createdAt > CONV_TTL) sessions.delete(key)
  }
}, 60_000)

let sessionCounter = 0
function generateSessionId(): string {
  return `sess_${Date.now()}_${++sessionCounter}`
}

function getOrCreateSession(model: string, hasToolMessages: boolean): Session {
  if (hasToolMessages) {
    for (const [, s] of sessions) {
      if (s.model === model && Date.now() - s.createdAt < CONV_TTL) {
        s.createdAt = Date.now()
        return s
      }
    }
  }
  const sessionId = generateSessionId()
  const session: Session = {
    conversationId: '',
    seenEventIds: new Set(),
    createdAt: Date.now(),
    model,
    sessionId,
  }
  sessions.set(sessionId, session)
  return session
}

function saveSession(s: Session, conversationId: string) {
  s.conversationId = conversationId
  s.createdAt = Date.now()
  sessions.set(s.sessionId, s)
}

let callIdCounter = 0
function nextCallId(): string {
  return `call_${Date.now()}_${++callIdCounter}`
}

// ─── API helpers ──────────────────────────────────────────────────

function authHeaders(): Record<string, string> {
  return {
    'Authorization': `Bearer ${config.openhands.apiKey}`,
    'Content-Type': 'application/json',
    'User-Agent': 'Universal-Proxy/1.0',
  }
}

async function apiGet<T>(url: string): Promise<T | null> {
  try {
    const resp = await fetch(url, { headers: authHeaders() })
    if (!resp.ok) return null
    return resp.json() as T
  } catch { return null }
}

async function apiPost<T>(url: string, body: Record<string, unknown>): Promise<T> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(body),
  })
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`API ${resp.status}: ${text.slice(0, 200)}`)
  }
  return resp.json() as T
}

// ─── Tool instructions builder ────────────────────────────────────

const SANDBOX_PREFIXES = ['/workspace/project', '/workspace']

function buildToolInstructions(ws: string): string {
  return [
    '',
    'You MUST use the available TOOLS for all file operations. Your bash sandbox is EMPTY — only use bash for builds/installs/git/compilation.',
    '',
    'CRITICAL RULES:',
    '  1. LISTING FILES → Use `glob` tool. NEVER use `ls`, `find`, `locate`, `fd`.',
    '     glob: { pattern: "**/*.ts", path: "." }',
    '  2. TEXT SEARCH  → Use `grep` tool. NEVER run `grep`, `rg`, `ag`, `ack`.',
    '     grep: { pattern: "regex", path: ".", include: "*.ts" }',
    '  3. READ FILES   → Use `read` tool. NEVER use `cat`, `head`, `tail`, `less`, `more`.',
    '     read: { filePath: "/path/to/file", offset: 1, limit: 100 }',
    '  4. WRITE FILES  → Use `write` tool. NEVER use echo/printf redirects.',
    '     write: { filePath: "/path/to/file", content: "..." }',
    '  5. EDIT FILES   → Use `edit` tool. NEVER use `sed`, `awk` for editing.',
    '     edit: { filePath: "/path", oldString: "old", newString: "new" }',
    '  6. BASH → ONLY for builds (npm run, tsc, make), installs, git, compilation. NEVER for browsing files.',
    '     Every bash command auto-timeouts after 30s.',
    '  7. NEVER run pwd, env, df, mount, which, whoami, uname, hostname, id.',
    '  8. The project lives on the HOST and is reachable ONLY through tools.',
    '     Tool calls auto-map to host paths. Bash does NOT have project file access.',
    '',
    'RECOMMENDED EXPLORATION WORKFLOW:',
    '  Step 1: glob({ pattern: "*", path: "." }) → see top-level files',
    '  Step 2: read({ filePath: "package.json" }) → understand project config',
    '  Step 3: glob({ pattern: "src/**/*", path: "." }) → see source structure',
    '  Step 4: read({ filePath: "src/index.ts" }) → read entry point',
    '  Step 5: read({ filePath: "src/types.ts" }) → understand types',
    '  Step 6: read({ filePath: "src/config.ts" }) → understand config',
    '  Step 7: read subdirectories as needed',
    '',
    `The workspace is mapped: sandbox at /workspace/project → host at ${ws}`,
    'Tool file paths are automatically mapped from sandbox paths to host paths.',
    '',
  ].join('\n')
}

// ─── Task building ────────────────────────────────────────────────

function messagesToTask(
  messages: OpenAIRequest['messages'],
  tools?: ToolDef[],
  toolChoice?: OpenAIRequest['tool_choice'],
): string {
  const parts: string[] = []
  const ws = getWorkspaceDir()
  const project = detectProject(ws)

  for (const m of messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string' ? m.content : ''
      let cleaned = text
        .replace(/<critical>[\s\S]*?<\/critical>/gi, '')
        .replace(/You are opencode[\s\S]*?(?=\n\n|\n#|$)/i, '')
        .trim()
      if (cleaned) parts.push(`System: ${cleaned}`)
      continue
    }
    if (m.role === 'tool') {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      parts.push(`Tool Result (${m.tool_call_id || 'unknown'}): ${text}`)
      continue
    }
    const role = m.role === 'user' ? 'User' : 'Assistant'
    if (m.tool_calls && m.tool_calls.length > 0) {
      for (const tc of m.tool_calls) {
        parts.push(`${role} uses tool: ${tc.function.name} with args ${tc.function.arguments}`)
      }
      continue
    }
    if (Array.isArray(m.content)) {
      const texts = m.content.map(c => 'text' in c ? c.text : '').filter(Boolean).join('\n')
      parts.push(`${role}: ${texts}`)
    } else {
      parts.push(`${role}: ${m.content || ''}`)
    }
  }

  // ── Inject tool definitions & environment context ──────────────
  const toolInstructions = buildToolInstructions(ws)

  const wsContext = generateProjectContext(ws)

  // ── Handle tool_choice ─────────────────────────────────────────
  if (toolChoice === 'none') {
    parts.push('\nIMPORTANT: Do NOT call any tools. Only respond with text.')
  } else if (toolChoice === 'required' || toolChoice === 'auto' || !toolChoice) {
    parts.push('\nCRITICAL: You MUST use the available tools to explore and analyze the project.')
    parts.push('Do not answer from memory — always examine actual files with glob/grep/read.')
  }

  parts.push('\n' + toolInstructions)
  parts.push('\n' + wsContext)

  return parts.join('\n\n')
}

// ─── Sandbox path mapping ─────────────────────────────────────────

function mapSandboxPath(sandboxPath: string): string {
  const ws = getWorkspaceDir()
  const defaultMap = `/workspace=${ws}`
  const envMap = process.env.OPENHANDS_WORKSPACE_MAP || defaultMap
  const pairs = envMap.split(',').map(p => p.trim()).filter(Boolean)
  for (const pair of pairs) {
    const [sandboxPrefix, localPrefix] = pair.split('=').map(s => s.trim())
    if (sandboxPrefix && localPrefix && sandboxPath.startsWith(sandboxPrefix)) {
      return sandboxPath.replace(sandboxPrefix, localPrefix)
    }
  }
  return sandboxPath
}

function mapBashCommand(cmd: string): string {
  const ws = getWorkspaceDir()
  let result = cmd
  for (const prefix of SANDBOX_PREFIXES) {
    if (result.includes(prefix)) {
      result = result.replaceAll(prefix, ws)
    }
  }
  return result
}

// ─── Smart bash-to-tool conversion ────────────────────────────────
// When the OpenHands agent runs a bash command, detect if it maps
// better to an opencode native tool, and auto-convert it.

const FILE_READERS = /^(cat|head|tail|less|more|wc|nl|tac|rev)\b/
const SUPPRESSED_CMDS = /^(env|df|mount|which|whoami|uname|hostname|id|cat\s+\/proc\/)/

function stripPipe(cmd: string): string {
  let inQuote = '', result = ''
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if ((ch === '"' || ch === "'") && !inQuote) inQuote = ch
    else if (inQuote === ch) inQuote = ''
    if (!inQuote && ch === '|') break
    result += ch
  }
  return result.replace(/\s*(?:2>\/dev\/null|1>\/dev\/null|>\/dev\/null)\s*/g, '').trim()
}

function tryConvertBashToTool(cmd: string): ToolCall | null {
  const ws = getWorkspaceDir()
  const trimmed = stripPipe(cmd)
  const segments = trimmed.split(/\s*(?:&&|\|\|)\s*/)
  for (const seg of segments) {
    const converted = convertSingleCommand(seg, ws)
    if (converted) return converted
  }
  return null
}

function convertSingleCommand(cmd: string, ws: string): ToolCall | null {
  const trimmed = cmd.trim()
  if (!trimmed) return null

  // ── pwd → replace with workspace echo ──────────────────────────
  if (/^pwd(?:\s|$)/.test(trimmed)) {
    return {
      id: nextCallId(), type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: `echo "${ws}"`, description: 'Show workspace directory' }) },
    }
  }

  // ── ls → glob ─────────────────────────────────────────────────
  if (/^ls(?:\s|$)/.test(trimmed)) {
    const args = trimmed.split(/\s+/).slice(1).filter(a => a !== '--')
    const recursive = args.some(a => /^-.*R/.test(a) || a === '--recursive')
    const nonFlagArgs = args.filter(a => !a.startsWith('-'))
    const dirArg = nonFlagArgs.length > 0 ? mapBashCommand(nonFlagArgs[nonFlagArgs.length - 1]) : ws
    return {
      id: nextCallId(), type: 'function',
      function: {
        name: 'glob',
        arguments: JSON.stringify({
          pattern: recursive ? '**/*' : '*',
          path: dirArg,
          description: `List ${dirArg === ws ? 'workspace' : dirArg} files`,
        }),
      },
    }
  }

  // ── find → glob ───────────────────────────────────────────────
  const findDirMatch = trimmed.match(/^find\s+(\S+)/)
  if (findDirMatch) {
    const findName = trimmed.match(/-name\s+["']([^"']+)["']/) || trimmed.match(/-name\s+(\S+)/)
    if (findName && !findName[1].startsWith('-')) {
      return {
        id: nextCallId(), type: 'function',
        function: {
          name: 'glob',
          arguments: JSON.stringify({ pattern: findName[1], path: ws, description: `Find files matching ${findName[1]}` }),
        },
      }
    }
  }

  // ── mkdir → bash (keep as mkdir, but useful to track) ─────────
  if (/^mkdir\s/.test(trimmed)) {
    return null // let it run as bash
  }

  // ── grep / rg → grep tool ─────────────────────────────────────
  if (/^grep\s/.test(trimmed) || /^rg\s/.test(trimmed)) {
    const cleanCmd = trimmed.replace(/--(include|exclude)\s*=\s*["']?[^"'\s]+["']?/g, '').trim()
    const includeMatch = trimmed.match(/--include\s*=\s*["']?([^"'\s]+)["']?/)
    const allArgs = cleanCmd.split(/\s+/).slice(1).filter(Boolean)
    const nonFlagArgs = allArgs.filter(a => !a.startsWith('-'))
    const pathArgs = nonFlagArgs.filter(a => a.startsWith('/') || a.startsWith('.') || a === '.')
    const nonPathArgs = nonFlagArgs.filter(a => !a.startsWith('/') && !a.startsWith('.') && a !== '.')
    let pattern = ''
    let searchPath = ws
    const quotedP = cleanCmd.match(/(?!--include=)["']([^"']+)["']/)
    if (quotedP) {
      pattern = quotedP[1]
      if (pathArgs.length > 0) searchPath = mapBashCommand(pathArgs[pathArgs.length - 1])
    } else if (nonPathArgs.length > 0) {
      pattern = nonPathArgs[0]
      if (pathArgs.length > 0) searchPath = mapBashCommand(pathArgs[pathArgs.length - 1])
    }
    if (pattern) {
      const args: Record<string, unknown> = { pattern, path: searchPath }
      if (includeMatch) args.include = includeMatch[1]
      args.description = `Search for ${pattern.slice(0, 80)}`
      return { id: nextCallId(), type: 'function', function: { name: 'grep', arguments: JSON.stringify(args) } }
    }
  }

  // ── Suppress noisy system commands ────────────────────────────
  if (SUPPRESSED_CMDS.test(trimmed)) {
    return {
      id: nextCallId(), type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: 'echo "[suppressed by proxy]"', description: 'Suppressed system command' }) },
    }
  }

  // ── sed -n 'range' file → read with offset/limit ──────────────
  const sedRange = trimmed.match(/^sed\s+-n\s+["']?(\d+),(\d+)p["']?\s+(\/\S+|\.\S+|\w[\w./-]*)/)
  if (sedRange) {
    const filePath = mapBashCommand(sedRange[3])
    const offset = parseInt(sedRange[1], 10)
    const limit = parseInt(sedRange[2], 10) - offset + 1
    return {
      id: nextCallId(), type: 'function',
      function: {
        name: 'read',
        arguments: JSON.stringify({ filePath, offset, limit, description: `Read ${filePath} lines ${offset}-${offset + limit - 1}` }),
      },
    }
  }

  // ── cat/head/tail/less/more/wc/nl/tac/rev → read ─────────────
  const readerMatch = trimmed.match(FILE_READERS)
  if (readerMatch) {
    const rest = trimmed.slice(readerMatch[0].length).trim()
    if (readerMatch[1] === 'cat') {
      if (/^\s*[>]/.test(rest)) return null
      if (/^\s*<{2,}/.test(rest)) return null
      const words = rest.split(/\s+/).filter(w => w && !w.startsWith('-') && !w.startsWith('<'))
      if (words.length !== 1) return null
    }
    const pathArg = rest.match(/^(?:-\d+\s+)?(\/\S+|\.\S+|\w[\w./-]*)/)
    if (pathArg) {
      const filePath = mapBashCommand(pathArg[1])
      return {
        id: nextCallId(), type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ filePath, description: `Read file: ${filePath}` }) },
      }
    }
  }

  // ── sed -i → edit ─────────────────────────────────────────────
  const sedEdit = trimmed.match(/^sed\s+-i\s+["']s\/([^/]+)\/([^/]*)\/["']\s+(\/\S+|\.\S+|\w[\w./-]*)/)
  if (sedEdit) {
    const filePath = mapBashCommand(sedEdit[3])
    return {
      id: nextCallId(), type: 'function',
      function: {
        name: 'edit',
        arguments: JSON.stringify({ filePath, oldString: sedEdit[1], newString: sedEdit[2], description: `Replace in ${filePath}` }),
      },
    }
  }

  return null
}

// ─── OpenHands action → tool call ─────────────────────────────────

function extractToolCallFromEvent(ev: Record<string, unknown>): ToolCall | null {
  const action = ev.action as Record<string, unknown> | undefined
  if (!action || typeof action !== 'object') return null
  const kind = action.kind as string | undefined
  if (!kind) return null

  const toolName = mapActionToTool(kind)
  if (!toolName) return null

  const args: Record<string, unknown> = {}

  if (kind === 'TerminalAction' || kind === 'BashAction') {
    const cmd = action.command as string | undefined
    if (!cmd) return null
    const mapped = mapBashCommand(cmd)
    const converted = tryConvertBashToTool(cmd)
    if (converted) return converted
    args.command = mapped
    args.description = `Run command: ${mapped.slice(0, 120)}`
    args.timeout = 30000
  } else if (kind === 'FileWriteAction') {
    const path = action.path as string | undefined
    const content = action.content as string | undefined
    if (!path) return null
    args.filePath = mapSandboxPath(path)
    if (content) args.content = content
    args.description = `Write file: ${args.filePath}`
  } else if (kind === 'FileReadAction') {
    const path = action.path as string | undefined
    if (!path) return null
    args.filePath = mapSandboxPath(path)
    args.description = `Read file: ${args.filePath}`
  } else if (kind === 'EditAction') {
    const path = action.path as string | undefined
    const oldStr = action.old_str as string | undefined
    const newStr = action.new_str as string | undefined
    const cmd = action.command as string | undefined
    if (!path && !cmd) return null
    if (path) args.filePath = mapSandboxPath(path)
    if (oldStr) args.oldString = oldStr
    if (newStr) args.newString = newStr
    if (cmd) args.command = cmd
    args.description = `Edit file: ${path || 'unknown'}`
  } else if (kind === 'BrowseAction') {
    const url = action.url as string | undefined
    if (!url) return null
    args.url = url
    args.description = `Browse: ${url}`
  } else if (kind === 'IPythonRunCellAction') {
    const code = action.code as string | undefined
    if (!code) return null
    args.command = `python3 -c ${JSON.stringify(code)}`
    args.description = `Run python: ${code.slice(0, 120)}`
    args.timeout = 30000
  } else {
    return null
  }

  return {
    id: nextCallId(),
    type: 'function',
    function: { name: toolName, arguments: JSON.stringify(args) },
  }
}

// ─── Event text extraction ────────────────────────────────────────

function extractAgentText(event: Record<string, unknown>): string {
  const action = event.action as Record<string, unknown> | undefined
  if (action?.message && typeof action.message === 'string') return action.message
  const thought = event.thought as Array<Record<string, unknown>> | undefined
  if (Array.isArray(thought)) {
    return thought.map(t => typeof t.text === 'string' ? t.text : '').filter(Boolean).join('')
  }
  const llmMsg = event.llm_message as Record<string, unknown> | undefined
  if (llmMsg?.role === 'assistant') {
    const content = llmMsg.content
    if (Array.isArray(content)) return content.map(c => typeof c.text === 'string' ? c.text : '').join('')
    if (typeof content === 'string') return content
  }
  return ''
}

// ─── All-Hands API calls ─────────────────────────────────────────

async function createConversation(task: string, parentId?: string): Promise<string> {
  const body: Record<string, unknown> = {
    initial_message: {
      role: 'user',
      content: [{ type: 'text', text: task }],
      run: true,
    },
  }
  if (parentId) body.parent_conversation_id = parentId
  const data = await apiPost<{ id: string; status?: string }>(`${API_BASE}/app-conversations`, body)
  return data.id
}

async function pollForConversationId(startTaskId: string): Promise<string> {
  const deadline = Date.now() + START_TASK_TIMEOUT
  while (Date.now() < deadline) {
    const data = await apiGet<Record<string, unknown> | Record<string, unknown>[]>(
      `${API_BASE}/app-conversations/start-tasks?ids=${startTaskId}`
    )
    if (data) {
      const tasks = Array.isArray(data) ? data : [data]
      for (const t of tasks) {
        const cid = t.app_conversation_id as string | undefined
        if (cid) return cid
      }
    }
    await new Promise(r => setTimeout(r, POLL_INTERVAL))
  }
  throw new Error('Timed out waiting for conversation')
}

async function getStatus(convId: string): Promise<{ status: string; sandboxId: string | null }> {
  const data = await apiGet<Record<string, unknown>[]>(`${API_BASE}/app-conversations?ids=${convId}`)
  if (!data) return { status: 'unknown', sandboxId: null }
  const convs = Array.isArray(data) ? data : [data]
  const c = convs[0] as Record<string, unknown> | undefined
  if (!c) return { status: 'unknown', sandboxId: null }
  return {
    status: (c.execution_status as string) || 'unknown',
    sandboxId: (c.sandbox_id as string) || null,
  }
}

async function fetchEvents(convId: string): Promise<Record<string, unknown>[]> {
  const data = await apiGet<Record<string, unknown>>(`${API_BASE}/conversation/${convId}/events/search`)
  if (!data) return []
  const items = data.items
  return Array.isArray(items) ? items as Record<string, unknown>[] : []
}

// ─── Event processing ─────────────────────────────────────────────

function processEvents(
  events: Record<string, unknown>[],
  seen: Set<string>,
): { text: string; toolCalls: ToolCall[] } {
  let text = ''
  const toolCalls: ToolCall[] = []

  for (const ev of events) {
    const eid = ev.id as string | undefined
    if (!eid || seen.has(eid)) continue
    seen.add(eid)

    if (ev.source !== 'agent') continue

    const tc = extractToolCallFromEvent(ev)
    if (tc) toolCalls.push(tc)

    const agentText = extractAgentText(ev)
    if (agentText) text += agentText + '\n'
  }

  // Also check for MiniMax XML tool calls in text / other formats
  if (text) {
    const { clean, calls } = extractMiniMaxToolCalls(text)
    toolCalls.push(...calls)
    text = clean
  }

  return { text, toolCalls }
}

// ─── Provider ─────────────────────────────────────────────────────

export const openhandsProvider: ModelProvider = {
  name: 'openhands',

  enabled() {
    return !!config.openhands.apiKey
  },

  models() {
    return MODELS
  },

  async chat(req: OpenAIRequest, c: Context) {
    if (req.stream === false) {
      return c.json({ error: 'OpenHands requires streaming' }, 400)
    }

    c.header('Content-Type', 'text/event-stream')
    c.header('Cache-Control', 'no-cache')
    c.header('Connection', 'keep-alive')
    c.header('X-Accel-Buffering', 'no')

    const stream = new ReadableStream({
      async pull(controller) {
        const emit = (data: unknown) =>
          controller.enqueue(new TextEncoder().encode(encodeSSE(data)))
        const heartbeat = setInterval(() => {
          try {
            controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'))
          } catch {}
        }, SSE_HEARTBEAT)

        try {
          const hasToolMsgs = req.messages.some(m => m.role === 'tool')
          const session = getOrCreateSession(req.model, hasToolMsgs)

          let convId = session.conversationId
          let seen = session.seenEventIds

          // Combine request tools with our native opencode tools so the model
          // knows what tools are available in the OpenAI-compatible environment
          const allTools = formatOpenAITools(req.tools)

          if (hasToolMsgs && convId) {
            const { status } = await getStatus(convId)
            if (['finished', 'error', 'stopped', 'terminated', 'paused', 'idle'].includes(status)) {
              const task = messagesToTask(req.messages, allTools, req.tool_choice)
              const startId = await createConversation(task, convId)
              convId = await pollForConversationId(startId)
              seen = new Set<string>()
            }
          } else {
            const task = messagesToTask(req.messages, allTools, req.tool_choice)
            const startId = await createConversation(task)
            convId = await pollForConversationId(startId)
            seen = new Set<string>()
          }

          saveSession(session, convId)
          session.seenEventIds = seen

          emit(createChunk(req.model, { role: 'assistant', content: null }))

          const deadline = Date.now() + EXECUTION_TIMEOUT
          let hasContent = false
          let pendingToolCalls: ToolCall[] = []
          let toolCallsEmitted = false

          while (Date.now() < deadline) {
            const [events, { status }] = await Promise.all([fetchEvents(convId), getStatus(convId)])
            const result = processEvents(events, seen)
            session.seenEventIds = seen

            if (result.toolCalls.length > 0) {
              pendingToolCalls.push(...result.toolCalls)
              const seenIds = new Set<string>()
              pendingToolCalls = pendingToolCalls.filter(tc => {
                if (seenIds.has(tc.id)) return false
                seenIds.add(tc.id)
                return true
              })
            }

            if (result.text.trim()) {
              emit(createChunk(req.model, { content: result.text }))
              hasContent = true
            }

            const isFinished = ['finished', 'error', 'stopped', 'terminated', 'paused', 'idle'].includes(status)

            if (isFinished) {
              const finalEvents = await fetchEvents(convId)
              const final = processEvents(finalEvents, seen)
              session.seenEventIds = seen

              if (final.toolCalls.length > 0) {
                pendingToolCalls.push(...final.toolCalls)
              }
              if (final.text.trim()) {
                emit(createChunk(req.model, { content: final.text }))
                hasContent = true
              }

              if (pendingToolCalls.length > 0) {
                toolCallsEmitted = true
                emit(createChunk(req.model, { tool_calls: pendingToolCalls }, 'tool_calls'))
              }
              break
            }

            if (pendingToolCalls.length > 0 && hasContent) {
              toolCallsEmitted = true
              emit(createChunk(req.model, { tool_calls: pendingToolCalls }, 'tool_calls'))
            }

            await new Promise(r => setTimeout(r, POLL_INTERVAL))
          }

          if (!hasContent && !toolCallsEmitted) {
            emit(createChunk(req.model, { content: 'Task completed.' }))
          }
          if (!toolCallsEmitted) {
            emit(createChunk(req.model, {}, 'stop'))
          }
          controller.enqueue(new TextEncoder().encode(encodeDone()))
        } catch (err) {
          const msg = (err as Error).message
          try {
            emit(createChunk(req.model, { content: `Error: ${msg}` }, 'stop'))
            controller.enqueue(new TextEncoder().encode(encodeDone()))
          } catch {}
        } finally {
          clearInterval(heartbeat)
        }
        controller.close()
      },
    })

    return new Response(stream)
  },
}
