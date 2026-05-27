# Universal Proxy — OpenAI-Compatible Multi-Provider API Gateway

[![Build & Release](https://github.com/HautlyS/any-proxy/actions/workflows/ci.yml/badge.svg)](https://github.com/HautlyS/any-proxy/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-blue)](tsconfig.json)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

**Universal Proxy** is a lightweight, OpenAI-compatible API gateway that proxies requests to **multiple AI providers** through a single unified endpoint. It uses **Playwright** for browser-based authentication — no official API keys required for most providers — and translates native provider protocols into the standard OpenAI chat completions format.

---

## Features

- **Single API, Multiple Providers**: `POST /v1/chat/completions` routes to DeepSeek, Qwen/QwQ, Xiaomi Mimo, Claude.ai, Z.ai (GLM), and OpenHands (All-Hands) based on model prefix
- **Zero Official API Keys**: Most providers use Playwright browser automation — no API keys needed (exceptions: Claude, Z.ai official, OpenHands)
- **Streaming & Non-Streaming**: Full SSE streaming support with `data: [DONE]` termination
- **Tool Calling**: Native tool call extraction from `<tool_call>` XML tags and automatic provider conversation session management
- **Smart Bash-to-Tool Conversion**: The OpenHands agent automatically converts `ls`→`glob`, `cat`→`read`, `grep`→`grep`, `sed`→`edit` — no more wasted commands
- **Auto Key Rotation**: Built-in `proxy-ctl` CLI with automatic API key rotation on rate limits, timeouts, or auth errors
- **Systemd Integration**: First-class systemd user service support with daemon-reload, restart, and journalctl logging
- **Docker & Docker Compose**: Ready-to-run container images with Playwright + Chromium pre-installed
- **CI/CD Pipeline**: GitHub Actions builds `.deb` packages and Windows `.exe` binaries for all proxies

---

## Architecture

> **Visual architecture diagram:** [docs/architecture.svg](docs/architecture.svg) — an animated SVG showing the full request flow.
>
> Or see the text diagram below for a quick overview.

```
┌───────────────────────────────────────────────────────────────┐
│                        Client (any OpenAI SDK)                │
│  curl /openai.js / litellm / openhands / continue.dev        │
└─────────────────┬─────────────────────────────────────────────┘
                  │  POST /v1/chat/completions { model, messages }
                  │
                  ▼
┌───────────────────────────────────────────────────────────────┐
│                    Universal Proxy (Hono + TS)               │
│                                                               │
│  ┌─────────────┐    ┌────────────────────────────────────┐  │
│  │ Auth Middle  │    │  Router (prefix + / separator)    │  │
│  │ (API Key)    │───►│                                  │  │
│  └─────────────┘    │  deepseek-*  → DeepSeek           │  │
│                      │  ds-*        → DeepSeek           │  │
│                      │  qwen-*      → Qwen               │  │
│                      │  qwq-*       → Qwen (thinking)   │  │
│                      │  mimo-*      → Xiaomi Mimo        │  │
│                      │  claude-*    → Claude.ai           │  │
│                      │  glm-*       → Z.ai / Zhipu      │  │
│                      │  zai-*       → Z.ai             │  │
│                      │  openhands-* → OpenHands          │  │
│                      │                                   │  │
│                      │  Also: provider/model format       │  │
│                      │  e.g. openhands/claude-sonnet-4    │  │
│                      └────────────────────────────────────┘  │
│                                                               │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  Provider Adapters                                     │  │
│  │                                                        │  │
│  │  DeepSeek  ── Playwright → grab session cookies      │  │
│  │              ── POST to /api/v0/chat/completion      │  │
│  │              ── Streams JSON lines, extracts tool    │  │
│  │                 calls from <tool_call> XML           │  │
│  │                                                        │  │
│  │  Qwen      ── Playwright → capture bx-* headers      │  │
│  │             ── Queue-based (serialized) requests      │  │
│  │             ── SSE over data: lines                  │  │
│  │                                                        │  │
│  │  Mimo      ── Multiple account cookie LB              │  │
│  │             ── config/models dynamic fetch            │  │
│  │             ── Go-based upstream proxy                │  │
│  │                                                        │  │
│  │  Claude    ── sessionKey + orgId cookies             │  │
│  │             ── Create conversation → send message    │  │
│  │             ── content_block_delta SSE               │  │
│  │                                                        │  │
│  │  Z.ai      ── Dual mode: official API or web         │  │
│  │             ── Bearer token or JWT cookie           │  │
│  │             ── Reasoning_content support             │  │
│  │                                                        │  │
│  │  OpenHands ── app.all-hands.dev API                  │  │
│  │             ── Session management + event polling     │  │
│  │             ── Smart bash→tool converter             │  │
│  │             ── Tool definition injection             │  │
│  │                                                        │  │
│  └────────────────────────────────────────────────────────┘  │
│                                                               │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  Response Formatter                                     │  │
│  │  ┌──────────┐  ┌───────────┐  ┌──────────────┐      │  │
│  │  │ Stream   │  │ Non-St   │  │ Tool Call    │      │  │
│  │  │Chunk SSE │  │JSON Resp  │  │ Extraction   │      │  │
│  │  └──────────┘  └───────────┘  └──────────────┘      │  │
│  └────────────────────────────────────────────────────────┘  │
│                                                               │
│              ┌──────────────────────────────────────┐        │
│              │  proxy-ctl (key rotation + systemd)  │        │
│              │  └──────────────────────────────────────┘      │
└───────────────────────────────────────────────────────────────┘
```

### How Routing Works

The router uses **prefix matching** — a model string like `deepseek-v4-flash` or `openhands/minimax-m2.7` is matched against registered prefixes (`deepseek-`, `ds-`, `qwen-`, `qwq-`, `mimo-`, `claude-`, `glm-`, `zai-`, `openhands-`). The `/` separator format is also supported for full LiteLLM compatibility:

```
litellm_proxy/deepseek-v4-flash   →  deepseek- prefix match
openhands/claude-sonnet-4        →  openhands- prefix match
```

## Quick Demo

Try it in 60 seconds:

```bash
# Start the proxy (requires providers configured in .env)
npm start

# Test with any OpenAI SDK — just change the baseURL
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4-flash",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": false
  }'

# List available models
curl http://localhost:3000/v1/models | jq '.data[].id'
```

> 💡 **Pro tip:** Every provider has a different prefix — use `/v1/models` to discover them all.

---

## Quick Start

### 1. Clone & Install

```bash
git clone https://github.com/HautlyS/any-proxy.git
cd any-proxy

# Install Node.js dependencies
npm install

# Install Playwright + Chromium
npx playwright install chromium
```

### 2. Configure

Copy `.env.example` (if present) or create your own `.env`:

```bash
cp .env.example .env   # Or create manually
```

**Required env vars** (provider-specific):

| Variable | Description |
|---|---|
| `PORT` | Server port (default `3000`) |
| `API_KEY` | Global auth key for all endpoints |
| `DEEPSEEK_EMAIL` / `DEEPSEEK_PASSWORD` | DeepSeek login credentials |
| `QWEN_EMAIL` / `QWEN_PASSWORD` | Qwen login credentials |
| `MIMO_SERVICE_TOKENS` / `MIMO_USER_IDS` / `MIMO_XIAOMI_CHATBOT_PHS` | Mimo service tokens |
| `CLAUDE_SESSION_KEY` / `CLAUDE_ORG_ID` | Claude session key + org |
| `ZAI_API_KEY` / `ZAI_JWT_TOKEN` | Z.ai official API key or JWT |
| `OPENHANDS_API_KEY` | OpenHands API key (required) |

Interactive setup via:

```bash
./setup.sh
```

### 3. Start

```bash
# Development (hot-reload)
npm run dev

# Production
npm start
```

---

## API Endpoints

All endpoints are **OpenAI-compatible** — use any OpenAI SDK, just change the `baseURL`.

### `GET /health`

```json
{ "status": "ok", "providers": ["deepseek", "qwen", "mimo", "claude", "zai", "openhands"], "endpoints": ["/v1/models", "/v1/chat/completions"] }
```

### `GET /v1/models`

Lists all available models with their provider prefix:

```json
{
  "object": "list",
  "data": [
    { "id": "deepseek-v4-flash", "object": "model", "owned_by": "deepseek" },
    { "id": "deepseek-v4-flash-thinking", "object": "model", "owned_by": "deepseek" },
    { "id": "qwen-max", "object": "model", "owned_by": "qwen" },
    { "id": "qwen-plus", "object": "model", "owned_by": "qwen" },
    { "id": "claude-sonnet-4", "object": "model", "owned_by": "claude" },
    { "id": "glm-5", "object": "model", "owned_by": "zhipu" },
    { "id": "openhands-minimax-m2.7", "object": "model", "owned_by": "openhands" }
  ]
}
```

### `POST /v1/chat/completions`

Standard OpenAI request body. **Streaming is the default** (`stream !== false`).

**Request**:
```json
{
  "model": "deepseek-v4-flash",
  "messages": [{ "role": "user", "content": "Hello!" }],
  "stream": true
}
```

**Response** (streaming — SSE):
```
data: {"id":"chatcmpl-...","choices":[{"delta":{"content":"Hi!"},"index":0}]}
data: [DONE]
```

**Response** (non-streaming):
```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "choices": [{
    "index": 0,
    "message": { "role": "assistant", "content": "Hi!" },
    "finish_reason": "stop"
  }]
}
```

---

## Provider Deep-Dive

### DeepSeek (`deepseek-`, `ds-`)

- **Auth**: Playwright-driven — opens `chat.deepseek.com`, presses a key to trigger a request, captures the resulting `x-ds-pow-response`, `x-hif-dliq`, `x-hif-leim` headers and cookies
- **Request**: `POST /api/v0/chat/completion` with `model_type`, `thinking_enabled`, `chat_session_id`, `parent_message_id`
- **Output**: Streaming JSON lines — type `thinking` and `text` → converted to SSE chunks with `reasoning_content`
- **Tool Calls**: `<tool_call>` XML extracted from response text

### Qwen (`qwen-`, `qwq-`)

- **Auth**: Playwright → navigates `chat.qwen.ai`, captures `bx-ua`, `bx-umidtoken`, `bx-v`, `authorization`, `cookie` headers
- **Request**: Serialized queue (one-at-a-time) via `requestQueue` promise chain
- **Models**: `qwen-max`, `qwen-plus`, `qwen-turbo`, `qwen2.5-max`, `qwen-coder`, `qwq-plus`, `qwq-max`
- **Output**: Standard `data:` SSE lines → converted to OpenAI format

### Xiaomi Mimo (`mimo-`)

- **Auth**: **Service tokens only** — no Playwright needed. Reads from `serviceTokens` env var, supports multi-account round-robin
- **Request**: `POST /open-apis/bot/chat` with `xiaomichatbot_ph` query param for load balancing
- **Models**: Dynamic fetch from `GET /open-apis/bot/config` or fallback defaults (`mimo-v2.5`, `mimo-pro`, `mimo-v2.5-thinking`)
- **Output**: SSE `data:` lines

### Claude (`claude-`)

- **Auth**: `sessionKey` cookie + `orgId` path — creates a conversation via `POST /api/organizations/{orgId}/chat_conversations`
- **Request**: `POST /api/organizations/{orgId}/chat_conversations/{convId}/completion`
- **Output**: `content_block_delta` and `message_stop` events from the Anthropic API
- **Note**: Requires `CLAUDE_SESSION_KEY` (sk-ant-...) and `CLAUDE_ORG_ID`

### Z.ai / Zhipu (`glm-`, `zai-`)

- **Dual Mode**: If `ZAI_API_KEY` is set → uses official `api.z.ai` endpoint with Bearer token; otherwise → JWT cookie + Playwright headers
- **Models**: `glm-5`, `glm-4.7`, `glm-4.6`, `glm-4.5`, `glm-4.5-flash` — all with optional `-thinking` and `-search` variants
- **Output**: Standard SSE `data:` with `reasoning_content` support
- **Tool Calls**: Extracted from response text or from `choices[0].message.tool_calls`

### OpenHands (`openhands-`)

- **Auth**: `OPENHANDS_API_KEY` (required) + `All-Hands` server at `https://app.all-hands.dev`
- **Workflow**:
  1. Creates a conversation via `POST /api/v1/app-conversations`
  2. Polls for `startTasks` → `app_conversation_id`
  3. Streams SSE chunks while polling events every 200ms
  4. Processes agent events: extracts tool calls, converts bash→smart tools
  5. **Smart converter**: `ls`→`glob`, `cat`→`read`, `grep`→`grep`, `sed`→`edit`, `pwd`→`echo $PWD`, `env`/`df`/`mount`→suppressed
  6. **Heartbeat**: 10s keep-alive to prevent connection timeout
- **Session**: TTL 1h, auto-cleanup every 60s
- **Timeout**: 30min max execution, 15s start task, 200ms poll interval

---

## Tool Calling

All providers support **function calling** via OpenAI's tool calling protocol. The proxy:

1. **Injects** tool definitions into the system prompt as `<tool_call>` XML instructions
2. **Extracts** tool calls from response text (both `<tool_call>` JSON and from the `tool_calls` array in the response)
3. **Converts** them to OpenAI-compatible `ToolCall` objects
4. **Emits** them in SSE chunks as `tool_calls` finish reason

Special for OpenHands: the proxy includes a full **bash-to-tool converter** that translates shell commands into native tool calls:

| Shell | Tool | How |
|---|---|---|
| `ls` | `glob(pattern, path)` | Lists files |
| `find -name` | `glob(pattern, path)` | Finds files |
| `grep` / `rg` | `grep(pattern, path)` | Searches content |
| `cat` / `head` / `tail` | `read(filePath)` | Reads files |
| `sed -i` | `edit(filePath)` | Edits files |
| `env` / `df` / `mount` | `echo "[suppressed]"` | Suppressed |
| `pwd` | `echo "{workspace}"` | Returns workspace path |

---

## CLI Tools

### `proxy-ctl` — Key Rotation + Systemd Manager

The CLI (`any-proxy-ctl` at `src/proxy-ctl.ts`) manages **auto-rotating API keys**:

```
Usage: any-proxy-ctl <command> [args]

Commands:
  serve           Start the proxy with auto key rotation
  start/stop      Systemd start/stop
  restart         Systemd restart
  status          Show proxy status and active key
  rotate          Force rotate to next API key
  log             Follow proxy logs via journalctl

Key management:
  key list        List all API keys
  key add <key>   Add a new API key
  key rm <idx>    Remove a key by index or prefix
```

Keys are stored in `keys.json` and the proxy auto-rotates when it detects:
- Rate limit (429), timeout, ECONNREFUSED, ECONNRESET
- Bad gateway (502), gateway timeout (504)
- Unauthorized (401), Forbidden (403)

---

## Deployment

### Docker

```bash
docker build -t universal-proxy .
docker run -p 3000:3000 --env-file .env universal-proxy
```

### Docker Compose

```bash
docker compose up -d
```

See `docker-compose.yml` for volume mounts (browser profiles persist between restarts).

### Systemd

```bash
# Install systemd user service
cp deploy/universal-proxy.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now universal-proxy

# View logs
journalctl --user -u universal-proxy -f
```

---

## Contributing / How to Help

We welcome contributions! Here's how you can help:

### 🚀 Easy Ways to Contribute

1. **Add a new provider** — see [`src/providers/base.ts`](src/providers/base.ts) for the `ModelProvider` interface. Implement `chat(req, c)` and `models()`, then register in `src/index.ts`:

   ```typescript
   import { myProvider } from './providers/myprovider.ts'
   registerProvider('my-', myProvider)
   ```

2. **Improve the smart bash-to-tool converter** — the OpenHands agent converter at `src/providers/openhands.ts:300-436` maps shell commands to tool calls. Add more conversions!

3. **Fix Playwright auth** — browser-based auth is fragile. If a provider changes its login flow, update the header capture logic in `refreshHeaders()`.

4. **Add test coverage** — the project has no tests. Add e2e tests with a mock server.

5. **Documentation** — improve this README, add API docs, write usage examples.

### 🐛 Report Bugs

Open an issue at [github.com/HautlyS/any-proxy/issues](https://github.com/HautlyS/any-proxy/issues) with:
- Your `.env` config (secrets redacted)
- Provider + model
- Full error log (journalctl or console output)

### 💡 Feature Requests

- **Add LiteLLM pass-through** for any provider
- **Add rate limiting** per provider
- **Add caching** (response cache for identical requests)
- **Add dashboard** — web UI for monitoring requests

### 🛠️ Development

```bash
# Clone
git clone https://github.com/HautlyS/any-proxy.git

# Install
npm install && npx playwright install chromium

# Dev server (hot-reload)
npm run dev

# Build
npm run build
```

---

## License

This project is licensed under the **MIT License**. See [LICENSE](LICENSE) for details.

---

## Acknowledgments

- [Hono](https://hono.dev) — lightweight HTTP framework
- [Playwright](https://playwright.dev) — browser automation
- [OpenHands](https://all-hands.dev) — AI agent platform
- [LiteLLM](https://litellm.ai) — for the `/` separator model format inspiration
- All provider teams for their amazing AI services

---

<p align="center">
  <a href="#"><img alt="Terminal Demo" src="https://img.shields.io/badge/▶-Live_Demo-blueviolet?style=for-the-badge"></a>
  <a href="#quick-start"><img alt="Get Started" src="https://img.shields.io/badge/🚀-Get_Started-ff69b4?style=for-the-badge"></a>
  <a href="#contributing--how-to-help"><img alt="Contribute" src="https://img.shields.io/badge/🤝-Contribute-4c51?style=for-the-badge"></a>
</p>

<p align="center">
  <sub>Built with ❤️ by the Any-Proxy team & contributors.</sub>
  <br>
  <sub>⭐ Star us on GitHub — every star helps us grow!</sub>
</p>