#!/usr/bin/env bash
# Riprod macOS One-Line Installer
# Usage: curl -fsSL https://raw.githubusercontent.com/Phorceon/riprod/main/install.sh | bash
set -euo pipefail

REPO="Phorceon/riprod"
BRANCH="main"
INSTALL_DIR="${RIPROD_HOME:-$HOME/.riprod}"
BIN_DIR="$HOME/.local/bin"
TAR_URL="https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"

echo ""
echo "========================================="
echo "  Installing Riprod (macOS)"
echo "========================================="

if ! command -v swiftc >/dev/null 2>&1; then
  echo "[!] macOS Command Line Tools (swiftc) not found."
  echo "    Run: xcode-select --install"
  echo "    Then re-run this installer."
  exit 1
fi

node_major() {
  if ! command -v node >/dev/null 2>&1; then echo 0; return; fi
  node -v | sed 's/^v//' | cut -d. -f1
}

if [ "$(node_major)" -lt 22 ]; then
  echo "[1/4] Node.js 22+ not found. Trying Homebrew..."
  if command -v brew >/dev/null 2>&1; then
    brew install node
  fi
  if [ "$(node_major)" -lt 22 ]; then
    echo "Please install Node.js 22+ from https://nodejs.org/ and re-run this command."
    exit 1
  fi
fi
echo "[1/4] Node.js $(node -v) & Swift detected."

echo "[2/4] Downloading Riprod from GitHub..."
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

SAVED_ENV=""
if [ -f "$INSTALL_DIR/thunder/.env" ]; then
  SAVED_ENV="$(cat "$INSTALL_DIR/thunder/.env")"
fi

curl -fsSL "$TAR_URL" -o "$TMP_DIR/riprod.tar.gz"
tar -xzf "$TMP_DIR/riprod.tar.gz" -C "$TMP_DIR"
EXTRACTED="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"

rm -rf "$INSTALL_DIR"
mv "$EXTRACTED" "$INSTALL_DIR"
if [ -n "$SAVED_ENV" ]; then
  printf '%s' "$SAVED_ENV" > "$INSTALL_DIR/thunder/.env"
  chmod 600 "$INSTALL_DIR/thunder/.env"
fi

echo "[3/4] Building Thunder native macOS helper (riprod-mac)..."
cd "$INSTALL_DIR/thunder"
npm install --no-audit --no-fund >/dev/null
npm run build

echo "[4/4] Installing 'riprod' command to $BIN_DIR/riprod..."
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/riprod" <<EOF
#!/usr/bin/env bash
exec node "$INSTALL_DIR/bin/riprod.mjs" "\$@"
EOF
chmod +x "$BIN_DIR/riprod" "$INSTALL_DIR/bin/riprod.mjs"

SHELL_RC="$HOME/.zshrc"
[ -n "${BASH_VERSION:-}" ] && [ -f "$HOME/.bashrc" ] && SHELL_RC="$HOME/.bashrc"
if ! echo ":$PATH:" | grep -q ":$BIN_DIR:"; then
  if [ -f "$SHELL_RC" ] && ! grep -q "$BIN_DIR" "$SHELL_RC"; then
    echo "export PATH=\"$BIN_DIR:\$PATH\"" >> "$SHELL_RC"
  elif [ ! -f "$SHELL_RC" ]; then
    echo "export PATH=\"$BIN_DIR:\$PATH\"" > "$SHELL_RC"
  fi
  export PATH="$BIN_DIR:$PATH"
fi

if [ -f "$INSTALL_DIR/skills/riprod/SKILL.md" ]; then
  for sdir in "$HOME/.agents/skills/riprod" "$HOME/.claude/skills/riprod"; do
    mkdir -p "$sdir"
    cp "$INSTALL_DIR/skills/riprod/SKILL.md" "$sdir/SKILL.md"
  done
fi

echo ""
echo "Riprod installed to $INSTALL_DIR! (Agent skill installed to ~/.agents/skills/riprod)"
echo "Permissions reminder: System Settings -> Privacy & Security -> enable Screen Recording & Accessibility for your Terminal."
echo "Commands: riprod setup | riprod doctor | riprod run \"...\" | riprod mcp | riprod acp"

if [ "${RIPROD_SKIP_SETUP:-0}" != "1" ] && (exec </dev/tty) 2>/dev/null; then
  node "$INSTALL_DIR/bin/riprod.mjs" setup </dev/tty
fi
