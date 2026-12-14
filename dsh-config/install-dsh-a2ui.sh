#!/usr/bin/env bash
set -euo pipefail

PROFILE="web"
SYNC_AGENTS=0
SKIP_BUILD=0
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"

usage() {
  cat <<'EOF'
Usage: bash dsh-config/install-dsh-a2ui.sh [options]

Options:
  --profile <name>   Target DSH profile (default: web; recommended to verify web before desktop)
  --sync-agents      Append dsh-config/AGENTS.a2ui.md into ~/.dsh/AGENTS.md (with backup, idempotent)
  --skip-build       Skip npm ci && npm run build (use existing lib/)
  -h, --help         Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      PROFILE="${2:-}"
      shift 2
      ;;
    --sync-agents)
      SYNC_AGENTS=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PKG_DIR="$DSH_HOME/plugin-packages"
STATE_FILE="$DSH_HOME/dsh-genui-a2ui-state.json"
AGENTS_FILE="$DSH_HOME/AGENTS.md"

cd "$REPO_ROOT"

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "[1/4] Building dsh-genui-a2ui..."
  if [[ ! -d node_modules ]]; then
    npm ci
  fi
  npm run build
else
  echo "[1/4] Skipping build (--skip-build)."
fi

mkdir -p "$PKG_DIR"
echo "[2/4] Packing tarball into $PKG_DIR..."
TGZ_NAME="$(npm pack --pack-destination "$PKG_DIR" | tail -n 1)"
TGZ_PATH="$PKG_DIR/$TGZ_NAME"
echo "      Packed: $TGZ_PATH"

echo "[3/4] Installing into DSH profile '$PROFILE'..."
if command -v dsh >/dev/null 2>&1; then
  if ! dsh plugin --profile "$PROFILE" add "$TGZ_PATH"; then
    PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
    if [[ -d "$PROFILE_DIR" ]] && command -v pnpm >/dev/null 2>&1; then
      echo "      'dsh plugin' refused Electron-managed profile '$PROFILE'; falling back to pnpm in $PROFILE_DIR..."
      pnpm --dir "$PROFILE_DIR" add "file:$TGZ_PATH"
    else
      echo "      Could not install into '$PROFILE' automatically. Tarball is ready at: $TGZ_PATH" >&2
      exit 1
    fi
  fi
else
  echo "      'dsh' CLI not found in PATH; tarball is ready at: $TGZ_PATH"
  echo "      Install manually with: dsh plugin --profile $PROFILE add \"$TGZ_PATH\""
fi

if [[ ! -f "$STATE_FILE" ]]; then
  cp "$SCRIPT_DIR/dsh-genui-a2ui-state.json.example" "$STATE_FILE"
  echo "      Initialized state file: $STATE_FILE"
fi

echo "[4/4] Context rules..."
if [[ "$SYNC_AGENTS" -eq 1 ]]; then
  mkdir -p "$DSH_HOME/backups"
  if [[ -f "$AGENTS_FILE" ]]; then
    if grep -q "DSH A2UI 主动呈现偏好" "$AGENTS_FILE"; then
      echo "      $AGENTS_FILE already contains an A2UI preference section; skipped."
      echo "      Compare manually with: $SCRIPT_DIR/AGENTS.a2ui.md"
    else
      BACKUP="$DSH_HOME/backups/AGENTS.md.bak-$(date +%Y%m%d-%H%M%S)"
      cp "$AGENTS_FILE" "$BACKUP"
      printf '\n' >> "$AGENTS_FILE"
      cat "$SCRIPT_DIR/AGENTS.a2ui.md" >> "$AGENTS_FILE"
      echo "      Appended AGENTS.a2ui.md into $AGENTS_FILE (backup: $BACKUP)"
    fi
  else
    cp "$SCRIPT_DIR/AGENTS.a2ui.md" "$AGENTS_FILE"
    echo "      Created $AGENTS_FILE from AGENTS.a2ui.md"
  fi
else
  echo "      Skipped ~/.dsh/AGENTS.md sync (pass --sync-agents to append automatically)."
fi

echo "Done. Verify your profile with: dsh --profile $PROFILE"
