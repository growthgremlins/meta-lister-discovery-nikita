#!/bin/bash
# One-time setup of Dreidas AI Training on a Mac. Safe to run again (it only fills in what is missing).
#   1. Node.js 22 for the training tools (official nodejs.org build, checksum-verified, kept in the
#      training folder under ~/Library/Application Support; no admin password, nothing system-wide)
#   2. the tools' one dependency (the Anthropic SDK, pinned in package-lock.json)
#   3. Claude Code workspace settings for this exact folder
#   4. the AI model connection (an engineer does this once; Trainer D never handles keys)
#   5. a Desktop shortcut and the first dashboard launch
set -euo pipefail

AI_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(cd "$AI_DIR/.." && pwd)"
TRAINING_HOME="${DREIDAS_TRAINING_HOME:-$HOME/Library/Application Support/DreidasAITraining}"
NODE_VERSION="22.17.1"

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ask() { local reply; read -r -p "$1 " reply || true; printf '%s' "$reply"; }

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This setup is for macOS. On other systems see docs/ai-training/ENGINEER_SETUP.md." >&2
  exit 1
fi

node_ok() {
  [ -n "$1" ] && [ -x "$1" ] && "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null
}

say "Dreidas AI Training setup"
echo "Training folder in the repository: $AI_DIR"
echo "Training data on this Mac:          $TRAINING_HOME"
mkdir -p "$TRAINING_HOME/runtime"
chmod 700 "$TRAINING_HOME"

# 1. Node.js -----------------------------------------------------------------
NODE=""
for c in "$TRAINING_HOME/runtime/node/bin/node" "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
  if node_ok "$c"; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
  say "Installing Node.js $NODE_VERSION for the training tools"
  case "$(uname -m)" in
    arm64) ARCH=arm64 ;;
    x86_64) ARCH=x64 ;;
    *) echo "Unsupported Mac processor: $(uname -m)" >&2; exit 1 ;;
  esac
  NAME="node-v$NODE_VERSION-darwin-$ARCH"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  curl -fsSL --proto '=https' -o "$TMP/$NAME.tar.gz" "https://nodejs.org/dist/v$NODE_VERSION/$NAME.tar.gz"
  curl -fsSL --proto '=https' -o "$TMP/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  EXPECTED="$(awk -v f="$NAME.tar.gz" '$2 == f { print $1 }' "$TMP/SHASUMS256.txt")"
  ACTUAL="$(shasum -a 256 "$TMP/$NAME.tar.gz" | awk '{ print $1 }')"
  if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
    echo "The Node.js download did not match its published checksum. Nothing was installed." >&2
    exit 1
  fi
  tar -xzf "$TMP/$NAME.tar.gz" -C "$TRAINING_HOME/runtime"
  ln -sfn "$TRAINING_HOME/runtime/$NAME" "$TRAINING_HOME/runtime/node"
  NODE="$TRAINING_HOME/runtime/node/bin/node"
fi
echo "Node.js: $NODE ($("$NODE" --version))"

# 2. Dependency ---------------------------------------------------------------
say "Installing the training tools"
( cd "$AI_DIR" && PATH="$(dirname "$NODE"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error )
chmod +x "$AI_DIR/training" "$AI_DIR/"*.command 2>/dev/null || true

# 3. Claude Code workspace settings for this folder ----------------------------
# Keeps the repository's engineering CLAUDE.md out of Trainer D's Coach sessions, whatever the clone is called.
"$NODE" -e '
  const fs = require("fs");
  const [file, parent] = process.argv.slice(1);
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  cur.claudeMdExcludes = [parent + "/CLAUDE.md"];
  fs.writeFileSync(file, JSON.stringify(cur, null, 2) + "\n");
' "$AI_DIR/.claude/settings.local.json" "$REPO_DIR"
"$AI_DIR/training" status >/dev/null
echo "Training data is ready (7 starter categories on first run)."

# 4. AI model connection ---------------------------------------------------------
say "AI model connection (engineer step)"
if [ -n "${CLAUDECODE:-}" ]; then
  # `./training provider` refuses to run inside a Claude session on purpose, so the key never passes
  # through one. Say so plainly instead of letting the refusal look like a broken setup.
  echo "Skipped: this step reads the model credential and only runs in Terminal, not inside a Claude"
  echo "session. Everything else is set up. Finish by double-clicking 'Setup AI Training.command' in"
  echo "Finder, or run: ai-training/setup/setup-mac.sh"
  CHANGE="n"
else
  # Read the status once. Never `| grep -q` under pipefail: grep stopping at its first match kills the
  # writer (exit 141) and the test would read "connected" as "not connected" (test/scripts.test.mjs).
  PROVIDER_STATUS="$("$AI_DIR/training" provider status 2>&1 || true)"
  printf '%s\n' "$PROVIDER_STATUS"
  CHANGE="y"
  if grep -E '^Ready:' >/dev/null <<<"$PROVIDER_STATUS"; then
    CHANGE="$(ask 'A model is already connected. Change it? [y/N]')"
  fi
fi
if [[ "$CHANGE" =~ ^[Yy] ]]; then
  echo "How should the dashboard reach the AI model?"
  echo "  1) A Dreidas Claude API key (stored in this Mac's Keychain)"
  echo "  2) A Dreidas OpenAI API key (stored in this Mac's Keychain)"
  echo "  3) The Claude Code sign-in on this Mac (uses that person's Claude plan)"
  echo "  4) Skip for now (the dashboard will say testing is unavailable)"
  CHOICE="$(ask 'Choose 1, 2, 3 or 4:')"
  case "$CHOICE" in
    1|2)
      if [ "$CHOICE" = 1 ]; then PROVIDER=anthropic; else PROVIDER=openai; fi
      read -r -s -p "Paste the $PROVIDER API key (input is hidden), then press Return: " KEY; echo
      printf '%s' "$KEY" | "$AI_DIR/training" provider set "$PROVIDER"
      unset KEY
      ;;
    3)
      CLAUDE_BIN="$(command -v claude 2>/dev/null || true)"
      [ -z "$CLAUDE_BIN" ] && [ -x "$HOME/.local/bin/claude" ] && CLAUDE_BIN="$HOME/.local/bin/claude"
      if [ -z "$CLAUDE_BIN" ]; then
        echo "The Claude Code command is not installed. Install it with Anthropic's official installer"
        echo "(https://code.claude.com/docs/en/setup), sign in once by running 'claude', then run this setup again."
      else
        echo "Using $CLAUDE_BIN. If it is not signed in yet, run it once in Terminal and sign in."
        "$AI_DIR/training" provider set claude-cli --bin "$CLAUDE_BIN"
      fi
      ;;
    *) echo "Skipped. Run this setup again to connect a model." ;;
  esac
fi

# 5. Shortcut and first launch ----------------------------------------------------------
if [ ! -e "$HOME/Desktop/Open AI Training Dashboard.command" ]; then
  if [[ ! "$(ask 'Put an "Open AI Training Dashboard" shortcut on the Desktop? [Y/n]')" =~ ^[Nn] ]]; then
    ln -s "$AI_DIR/Open AI Training Dashboard.command" "$HOME/Desktop/Open AI Training Dashboard.command"
    echo "Shortcut created on the Desktop."
  fi
fi
say "Opening the AI Training Dashboard"
"$AI_DIR/training" dashboard
echo
echo "Setup finished. You can close this window."
