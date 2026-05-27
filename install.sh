#!/usr/bin/env bash
set -euo pipefail

# ────────────────────────────────────────────────────────────────
#  Any-Proxy Installer
#  Installs dependencies and configures systemd services
# ────────────────────────────────────────────────────────────────

BOLD='\033[1m'
GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

info()  { printf "${CYAN}::${NC} %s\n" "$*"; }
ok()    { printf "${GREEN}✓${NC} %s\n" "$*"; }
warn()  { printf "${YELLOW}⚠${NC} %s\n" "$*"; }
fail()  { printf "${RED}✗${NC} %s\n" "$*"; exit 1; }

INSTALL_DIR="/opt/any-proxy"
SYSTEMD_DIR="${HOME}/.config/systemd/user"
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"

# Check we're root or can sudo
if [ "$EUID" -ne 0 ]; then
  SUDO="sudo"
else
  SUDO=""
fi

header() {
  printf "\n${BOLD}%s${NC}\n" "$*"
  printf "%0.s─" $(seq 1 ${#1})
  printf "\n"
}

# ────────────────────────────────────────────────────────────────
#  Banner
# ────────────────────────────────────────────────────────────────
cat << 'EOF'
╔══════════════════════════════════════════════════════════╗
║           Any-Proxy — System Installer                   ║
║  Installs all proxies, dependencies, and systemd units   ║
╚══════════════════════════════════════════════════════════╝
EOF

# ────────────────────────────────────────────────────────────────
#  Phase 1: System dependencies
# ────────────────────────────────────────────────────────────────
header "Phase 1/6 — System Dependencies"

if command -v apt-get &>/dev/null; then
  info "Debian/Ubuntu detected. Installing system packages..."
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq \
    curl wget gnupg \
    nodejs npm \
    golang-go \
    build-essential \
    ca-certificates \
    > /dev/null 2>&1 || {
    warn "apt-get install had issues; continuing..."
  }
  ok "System packages installed"
elif command -v pacman &>/dev/null; then
  info "Arch Linux detected."
  $SUDO pacman -Sy --noconfirm nodejs npm go base-devel > /dev/null 2>&1 || true
  ok "System packages installed"
else
  warn "Unsupported package manager. Install Node.js 20+ and Go 1.21+ manually."
fi

# ────────────────────────────────────────────────────────────────
#  Phase 2: Copy files to install directory
# ────────────────────────────────────────────────────────────────
header "Phase 2/6 — Copying to ${INSTALL_DIR}"

$SUDO mkdir -p "$INSTALL_DIR"
$SUDO cp -r "$REPO_DIR/deepsproxy"   "$INSTALL_DIR/"
$SUDO cp -r "$REPO_DIR/qwenproxy"    "$INSTALL_DIR/"
$SUDO cp -r "$REPO_DIR/mimo-ai-proxy" "$INSTALL_DIR/"
$SUDO cp -r "$REPO_DIR/universal-proxy" "$INSTALL_DIR/"
$SUDO cp -r "$REPO_DIR/deploy"        "$INSTALL_DIR/"
$SUDO cp "$REPO_DIR/setup.sh"         "$INSTALL_DIR/"
ok "Files copied to ${INSTALL_DIR}"

# ────────────────────────────────────────────────────────────────
#  Phase 3: Install Node.js dependencies
# ────────────────────────────────────────────────────────────────
header "Phase 3/6 — Node.js Dependencies"

for dir in deepsproxy qwenproxy universal-proxy; do
  info "Installing dependencies for ${dir}..."
  cd "$INSTALL_DIR/$dir"
  if [ -f package.json ]; then
    npm install --omit=dev --no-audit --no-fund 2>&1 | tail -1 || warn "npm install had issues"
    ok "${dir} dependencies installed"
  fi
done

# ────────────────────────────────────────────────────────────────
#  Phase 4: Build Go proxy
# ────────────────────────────────────────────────────────────────
header "Phase 4/6 — Go Build (mimo-ai-proxy)"

cd "$INSTALL_DIR/mimo-ai-proxy"
if [ -f go.mod ]; then
  go mod tidy 2>&1 | tail -1 || true
  CGO_ENABLED=0 go build -ldflags="-s -w" -o mimoproxy main.go
  ok "mimoproxy binary built"
else
  warn "go.mod not found, skipping"
fi

# ────────────────────────────────────────────────────────────────
#  Phase 5: Install Playwright browsers
# ────────────────────────────────────────────────────────────────
header "Phase 5/6 — Playwright Browsers"

$SUDO npx playwright install chromium 2>&1 | tail -1 || warn "Playwright install had issues"
$SUDO npx playwright install-deps chromium 2>&1 | tail -1 || true
ok "Playwright browsers installed"

# ────────────────────────────────────────────────────────────────
#  Phase 6: Systemd services
# ────────────────────────────────────────────────────────────────
header "Phase 6/6 — Systemd Services"

mkdir -p "$SYSTEMD_DIR"
cp "$REPO_DIR/deploy/deepsproxy.service"       "$SYSTEMD_DIR/"
cp "$REPO_DIR/deploy/qwenproxy.service"        "$SYSTEMD_DIR/"
cp "$REPO_DIR/deploy/mimoproxy.service"        "$SYSTEMD_DIR/"
cp "$REPO_DIR/deploy/universal-proxy.service"  "$SYSTEMD_DIR/"

systemctl --user daemon-reload
ok "Systemd user services installed"

info "Enable & start with:"
echo "  systemctl --user enable --now deepsproxy"
echo "  systemctl --user enable --now qwenproxy"
echo "  systemctl --user enable --now mimoproxy"
echo "  systemctl --user enable --now universal-proxy"

# ────────────────────────────────────────────────────────────────
#  Done
# ────────────────────────────────────────────────────────────────
cat << EOF

${GREEN}Installation complete!${NC}

${BOLD}Quick Start:${NC}
  # First, configure your API keys:
  ${INSTALL_DIR}/setup.sh

  # Then enable services:
  systemctl --user enable --now deepsproxy
  systemctl --user enable --now universal-proxy

  # Check status:
  systemctl --user status deepsproxy

  # View logs:
  journalctl --user -u deepsproxy -f

EOF
