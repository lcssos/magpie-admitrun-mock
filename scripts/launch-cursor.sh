#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${APP_PATH:-/Applications/Cursor Private Inference.app}"
APP_BIN="$APP_PATH/Contents/MacOS/Cursor Private Inference"
PROXY_PORT="${PROXY_PORT:-3427}"
CA_DIR="${CA_DIR:-$HOME/.config/magpie/admitrun-mock}"
CA_CERT="$CA_DIR/ca.crt"
SETTINGS_FILE="${SETTINGS_FILE:-$HOME/Library/Application Support/Cursor Private Inference/User/settings.json}"
PRIVATE_INFERENCE_CONFIG="${CURSOR_PRIVATE_INFERENCE_CONFIG:-$HOME/.config/magpie/private-inference.toml}"
LAUNCH_LOG="${LAUNCH_LOG:-/tmp/cursor-private-inference-admitrun.log}"

cleanup_settings() {
  if [ ! -f "$SETTINGS_FILE" ]; then return 0; fi
  python3 - "$SETTINGS_FILE" "$PROXY_PORT" "$CA_DIR/cursor-proxy-ownership.json" <<'PYEOF'
import json, os, sys
path, port, ownership_path = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    sys.exit(0)
if not isinstance(data, dict):
    sys.exit(0)
changed = False
ownership = None
try:
    if os.path.exists(ownership_path):
        with open(ownership_path, "r", encoding="utf-8") as f:
            ownership = json.load(f)
except Exception:
    ownership = None
if isinstance(ownership, dict) and ownership.get("settingsPath") == path:
    owned_value = ownership.get("ownedValue") or f"http://127.0.0.1:{port}"
    previous = ownership.get("previous") or {}
    skipped = []
    for key in ("http.proxy", "https.proxy"):
        if data.get(key) != owned_value:
            skipped.append(key)
            continue
        entry = previous.get(key) or {}
        if entry.get("present"):
            if data.get(key) != entry.get("value"):
                data[key] = entry.get("value")
                changed = True
        else:
            if key in data:
                data.pop(key, None)
                changed = True
    if not skipped:
        try:
            os.remove(ownership_path)
        except OSError:
            pass
else:
    if data.get("http.proxy") == f"http://127.0.0.1:{port}":
        data.pop("http.proxy", None)
        changed = True
legacy_no_proxy = "localhost,127.0.0.1,::1,*.local"
if data.get("http.noProxy") == legacy_no_proxy or data.get("http.noProxy") == legacy_no_proxy.split(","):
    data.pop("http.noProxy", None)
    changed = True
if changed:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=4)
        f.write("\n")
PYEOF
}

if [ "${1:-}" = "--restore" ]; then
  cleanup_settings
  for key in HTTPS_PROXY HTTP_PROXY NO_PROXY NODE_EXTRA_CA_CERTS CURSOR_PRIVATE_INFERENCE_CONFIG CURSOR_LOCAL_AGENT_API_KEY; do
    /bin/launchctl unsetenv "$key" 2>/dev/null || true
  done
  LABEL="com.magpie.admitrun-mock.env"
  PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
  /bin/launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
  rm -f "$PLIST" "$CA_DIR/set-cursor-env.sh"
  EXT_OWNERSHIP="$CA_DIR/cursor-extension-ownership.json"
  if [ -f "$EXT_OWNERSHIP" ]; then
    EXT_DIR="$(python3 - "$EXT_OWNERSHIP" <<'PYEOF'
import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    path = data.get("path", "") if isinstance(data, dict) else ""
    if isinstance(path, str) and path.startswith("/"):
        print(path)
except Exception:
    pass
PYEOF
)"
    if [ -n "$EXT_DIR" ] && [ -d "$EXT_DIR" ]; then
      rm -rf "$EXT_DIR"
    fi
    rm -f "$EXT_OWNERSHIP"
  fi
  echo "已清理插件环境、LaunchAgent 与配套 Cursor 扩展；Cursor 设置中由插件占有的代理已按原值恢复。"
  exit 0
fi

if [ ! -x "$APP_BIN" ]; then
  echo "找不到 Cursor Private Inference 可执行文件：$APP_BIN" >&2
  exit 1
fi

STATE_FILE="$CA_DIR/state.json"
ACTUAL_PROXY_PORT="$PROXY_PORT"
if [ -f "$STATE_FILE" ]; then
  P="$(python3 - "$STATE_FILE" <<'PYEOF'
import json, sys
try:
    print(json.load(open(sys.argv[1], "r", encoding="utf-8")).get("proxyPort", ""))
except Exception:
    print("")
PYEOF
)"
  [ -n "$P" ] && ACTUAL_PROXY_PORT="$P"
fi
if ! nc -z 127.0.0.1 "$ACTUAL_PROXY_PORT" >/dev/null 2>&1; then
  echo "AdmitRun Mock 的 MITM 代理端口 127.0.0.1:${ACTUAL_PROXY_PORT} 未监听；请确认 magpie 已启动并启用插件。" >&2
  exit 1
fi
if [ ! -f "$PRIVATE_INFERENCE_CONFIG" ]; then
  mkdir -p "$(dirname "$PRIVATE_INFERENCE_CONFIG")"
  cp "$PROJECT_DIR/config/private-inference.toml" "$PRIVATE_INFERENCE_CONFIG"
fi
if [ -f "$HOME/.config/magpie/cursor-local.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$HOME/.config/magpie/cursor-local.env"
  set +a
fi

if pgrep -x "Cursor Private Inference" >/dev/null 2>&1; then
  echo "正在退出已有的 Cursor Private Inference..."
  osascript -e 'tell application "Cursor Private Inference" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    pgrep -x "Cursor Private Inference" >/dev/null 2>&1 || break
    sleep 0.5
  done
  if pgrep -x "Cursor Private Inference" >/dev/null 2>&1; then
    echo "Cursor Private Inference 仍在运行，请手动退出后重试。" >&2
    exit 1
  fi
fi

HTTPS_PROXY="http://127.0.0.1:${ACTUAL_PROXY_PORT}" \
HTTP_PROXY="http://127.0.0.1:${ACTUAL_PROXY_PORT}" \
NO_PROXY="localhost,127.0.0.1,::1,*.local" \
NODE_EXTRA_CA_CERTS="$CA_CERT" \
CURSOR_PRIVATE_INFERENCE_CONFIG="$PRIVATE_INFERENCE_CONFIG" \
nohup "$APP_BIN" >"$LAUNCH_LOG" 2>&1 &

echo "已启动 Cursor Private Inference（未修改 app；通过环境变量与插件托管的 http.proxy/https.proxy 走本地代理）"
echo "  MITM 代理：http://127.0.0.1:${ACTUAL_PROXY_PORT}"
echo "  私有推理配置：$PRIVATE_INFERENCE_CONFIG"
echo "  启动日志：$LAUNCH_LOG"
