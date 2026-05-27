#!/usr/bin/env bash
set -euo pipefail

# ──────────────────────────────────────────────────────────────────
#  Any-Proxy CLI Setup
#  Prompts for API keys and configures .env files — no secrets
#  are ever stored in .gitignore or tracked by git.
# ──────────────────────────────────────────────────────────────────

BOLD='\033[1m'
DIM='\033[2m'
GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

info()  { printf "${CYAN}::${NC} %s\n" "$*"; }
ok()    { printf "${GREEN}✓${NC} %s\n" "$*"; }
warn()  { printf "${YELLOW}⚠${NC} %s\n" "$*"; }
header(){ printf "\n${BOLD}%s${NC}\n" "$*"; }

ask() {
  local prompt="$1" var_name="$2" default="${3:-}"
  local val
  if [ -n "$default" ]; then
    read -r -p "$(printf "${BOLD}${prompt}${NC} ${DIM}[${default}]${NC}: ")" val
    val="${val:-$default}"
  else
    read -r -p "$(printf "${BOLD}${prompt}${NC}: ")" val
  fi
  eval "$var_name=\"$val\""
}

ask_secret() {
  local prompt="$1" var_name="$2"
  local val
  read -r -s -p "$(printf "${BOLD}${prompt}${NC}: ")" val
  echo
  eval "$var_name=\"$val\""
}

write_env() {
  local file="$1"
  shift
  if [ ! -f "$file" ]; then
    {
      for line in "$@"; do
        # Skip empty lines
        [ -z "$line" ] && continue
        # If line does not contain = , skip
        case "$line" in
          *=*) ;;
          *) continue ;;
        esac
        echo "$line"
      done
    } > "$file"
    ok "Created $(basename "$file")"
  else
    warn "$(basename "$file") already exists, skipping"
  fi
}

# ────────────────────────────────────────────────────────────────
#  Header
# ────────────────────────────────────────────────────────────────
cat << 'EOF'
╔══════════════════════════════════════════════════════════╗
║           Any-Proxy — Interactive Setup                  ║
║  Configure API keys for all proxy services securely.    ║
║  Secrets are written to .env files (gitignored).        ║
╚══════════════════════════════════════════════════════════╝
EOF

# ────────────────────────────────────────────────────────────────
#  Global settings (applied to all proxies)
# ────────────────────────────────────────────────────────────────
header "Global Settings"
ask "Port" GLOBAL_PORT "3000"
ask_secret "Global API Key (protect all endpoints)" GLOBAL_API_KEY

# ────────────────────────────────────────────────────────────────
#  1. DeepSeek Proxy
# ────────────────────────────────────────────────────────────────
header "1/4  DeepSeek Proxy (deepsproxy/)"
info "Proxy for chat.deepseek.com via Playwright"
ask "DeepSeek email" DS_EMAIL
ask_secret "DeepSeek password" DS_PASSWORD
write_env "deepsproxy/.env" \
  "PORT=${GLOBAL_PORT}" \
  "API_KEY=${GLOBAL_API_KEY}" \
  "DEEPSEEK_EMAIL=${DS_EMAIL}" \
  "DEEPSEEK_PASSWORD=${DS_PASSWORD}" \
  "PLAYWRIGHT_HEADLESS=true" \
  "PLAYWRIGHT_TIMEOUT=30000" \
  "LOG_LEVEL=info"

# ────────────────────────────────────────────────────────────────
#  2. Qwen Proxy
# ────────────────────────────────────────────────────────────────
header "2/4  Qwen Proxy (qwenproxy/)"
info "Proxy for chat.qwen.ai via Playwright"
ask "Qwen email" QWEN_EMAIL
ask_secret "Qwen password" QWEN_PASSWORD
write_env "qwenproxy/.env" \
  "PORT=${GLOBAL_PORT}" \
  "API_KEY=${GLOBAL_API_KEY}" \
  "QWEN_EMAIL=${QWEN_EMAIL}" \
  "QWEN_PASSWORD=${QWEN_PASSWORD}" \
  "BROWSER=chromium"

# ────────────────────────────────────────────────────────────────
#  3. Xiaomi Mimo Proxy
# ────────────────────────────────────────────────────────────────
header "3/4  Xiaomi Mimo Proxy (mimo-ai-proxy/)"
info "Go-based proxy for aistudio.xiaomimimo.com"
info "You can provide multiple accounts for load-balancing (comma-separated)."

ask "Service Token(s)" MIMO_TOKENS
ask "User ID(s)" MIMO_IDS
ask "Xiaomi Chatbot PH(s)" MIMO_PHS
write_env "mimo-ai-proxy/.env" \
  "PORT=${GLOBAL_PORT}" \
  "API_KEY=${GLOBAL_API_KEY}" \
  "SERVICE_TOKENS=${MIMO_TOKENS}" \
  "USER_IDS=${MIMO_IDS}" \
  "XIAOMI_CHATBOT_PHS=${MIMO_PHS}" \
  "CORS_ORIGIN=*"

# ────────────────────────────────────────────────────────────────
#  4. Universal Proxy
# ────────────────────────────────────────────────────────────────
header "4/4  Universal Proxy (universal-proxy/)"
info "Meta-proxy that routes to all providers by model prefix"
info "Reusing values from previous steps where possible."

DEEPSEEK_EMAIL_VAL="${DS_EMAIL:-}"
DEEPSEEK_PASS_VAL="${DS_PASSWORD:-}"
QWEN_EMAIL_VAL="${QWEN_EMAIL:-}"
QWEN_PASS_VAL="${QWEN_PASSWORD:-}"

if [ -z "$DEEPSEEK_EMAIL_VAL" ]; then
  ask "DeepSeek email (or reuse from above)" DEEPSEEK_EMAIL_VAL
  ask_secret "DeepSeek password" DEEPSEEK_PASS_VAL
fi

if [ -z "$QWEN_EMAIL_VAL" ]; then
  ask "Qwen email (or reuse from above)" QWEN_EMAIL_VAL
  ask_secret "Qwen password" QWEN_PASS_VAL
fi

ask "Claude Session Key (sk-ant-...)" CLAUDE_KEY
ask "Claude Org ID" CLAUDE_ORG
ask "Z.ai API Key" ZAI_KEY
ask "Z.ai JWT Token (optional)" ZAI_JWT
ask "OpenHands API Key (app.all-hands.dev)" OPENHANDS_KEY

write_env "universal-proxy/.env" \
  "PORT=${GLOBAL_PORT}" \
  "API_KEY=${GLOBAL_API_KEY}" \
  "DEEPSEEK_EMAIL=${DEEPSEEK_EMAIL_VAL}" \
  "DEEPSEEK_PASSWORD=${DEEPSEEK_PASS_VAL}" \
  "QWEN_EMAIL=${QWEN_EMAIL_VAL}" \
  "QWEN_PASSWORD=${QWEN_PASS_VAL}" \
  "MIMO_SERVICE_TOKENS=${MIMO_TOKENS}" \
  "MIMO_USER_IDS=${MIMO_IDS}" \
  "MIMO_XIAOMI_CHATBOT_PHS=${MIMO_PHS}" \
  "CLAUDE_SESSION_KEY=${CLAUDE_KEY}" \
  "CLAUDE_ORG_ID=${CLAUDE_ORG}" \
  "ZAI_API_KEY=${ZAI_KEY}" \
  "ZAI_JWT_TOKEN=${ZAI_JWT}" \
  "OPENHANDS_API_KEY=${OPENHANDS_KEY}" \
  "PLAYWRIGHT_HEADLESS=true" \
  "PLAYWRIGHT_TIMEOUT=30000"

# ────────────────────────────────────────────────────────────────
#  Systemd service (optional)
# ────────────────────────────────────────────────────────────────
header "Systemd Service"
if ask "Install systemd user services for the proxies?" REPLY; then
  SYSTEMD_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$SYSTEMD_DIR"
  # Systemd files will be generated by install.sh
  info "Run ./install.sh to set up systemd services"
fi

# ────────────────────────────────────────────────────────────────
#  Summary
# ────────────────────────────────────────────────────────────────
cat << EOF

${GREEN}✓ Setup complete!${NC}

Created .env files:
  • deepsproxy/.env
  • qwenproxy/.env
  • mimo-ai-proxy/.env
  • universal-proxy/.env

${BOLD}Next steps:${NC}
  1. Install dependencies:
     cd deepsproxy  && npm install && npx playwright install
     cd qwenproxy   && npm install && npx playwright install
     cd mimo-ai-proxy && go mod tidy
     cd universal-proxy && npm install

  2. (Optional) Install systemd services:
     cp deploy/*.service ~/.config/systemd/user/
     systemctl --user daemon-reload

  3. Start a proxy:
     cd deepsproxy && npm start
     # or with systemd:
     systemctl --user start deepsproxy

  4. Test:
     curl http://localhost:${GLOBAL_PORT:-3000}/health

EOF
