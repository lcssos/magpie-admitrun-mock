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

if [ "${1:-}" = "--restore" ]; then
  python3 - "$SETTINGS_FILE" <<'PYEOF'
import json, os, shutil, sys
path = sys.argv[1]
backup = path + ".admitrun-mock.bak"
if os.path.exists(backup):
    shutil.copy2(backup, path)
    os.remove(backup)
    print("已从备份恢复 Cursor 用户设置")
elif os.path.exists(path):
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    data.pop("http.proxy", None)
    data.pop("http.noProxy", None)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=4)
        f.write("\n")
    print("已移除 Cursor 用户设置中的 http.proxy / http.noProxy")
PYEOF
  echo "已停止 AdmitRun Mock 代理配置；重新启动 Cursor 即可恢复正常网络设置。"
  exit 0
fi

if [ ! -x "$APP_BIN" ]; then
  echo "找不到 Cursor Private Inference 可执行文件：$APP_BIN" >&2
  echo "可用 APP_PATH 环境变量指定 app 路径。" >&2
  exit 1
fi

STATE_FILE="$CA_DIR/state.json"
STATE_PROXY_PORT=""
if [ -f "$STATE_FILE" ]; then
  STATE_PROXY_PORT="$(python3 - "$STATE_FILE" <<'PYEOF'
import json, sys
try:
    data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    print(data.get("proxyPort", ""))
except Exception:
    print("")
PYEOF
)"
fi
ACTUAL_PROXY_PORT="${STATE_PROXY_PORT:-$PROXY_PORT}"

if ! nc -z 127.0.0.1 "$ACTUAL_PROXY_PORT" >/dev/null 2>&1; then
  echo "AdmitRun Mock 的 MITM 代理端口 127.0.0.1:${ACTUAL_PROXY_PORT} 未监听；请检查插件日志。" >&2
  echo "请确认 magpie 已启动，且已加载并启用本插件：" >&2
  echo "  /Applications/magpie.app/Contents/MacOS/magpie plugin add \"$PROJECT_DIR\"" >&2
  exit 1
fi

if [ ! -f "$CA_CERT" ]; then
  "$PROJECT_DIR/scripts/init-ca.sh"
fi
if ! security find-certificate -c "Magpie AdmitRun Mock CA" "$HOME/Library/Keychains/login.keychain-db" >/dev/null 2>&1; then
  echo "登录钥匙串尚未信任插件 CA；请先执行：" >&2
  echo "  \"$PROJECT_DIR/scripts/install-ca.sh\"" >&2
  exit 1
fi

if [ ! -f "$PRIVATE_INFERENCE_CONFIG" ]; then
  mkdir -p "$(dirname "$PRIVATE_INFERENCE_CONFIG")"
  cp "$PROJECT_DIR/config/private-inference.toml" "$PRIVATE_INFERENCE_CONFIG"
  echo "已创建私有推理配置：$PRIVATE_INFERENCE_CONFIG"
fi

python3 - "$SETTINGS_FILE" "$ACTUAL_PROXY_PORT" <<'PYEOF'
import json, os, shutil, sys
path, proxy_port = sys.argv[1], sys.argv[2]
os.makedirs(os.path.dirname(path), exist_ok=True)
data = {}
if os.path.exists(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {}
    backup = path + ".admitrun-mock.bak"
    if not os.path.exists(backup):
        shutil.copy2(path, backup)
data["http.proxy"] = f"http://127.0.0.1:{proxy_port}"
data["http.noProxy"] = "localhost,127.0.0.1,::1,*.local"
with open(path, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=4)
    f.write("\n")
print(f"已设置 Cursor 用户设置 http.proxy=http://127.0.0.1:{proxy_port}")
PYEOF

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

if [ -f "$HOME/.config/magpie/cursor-local.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$HOME/.config/magpie/cursor-local.env"
  set +a
fi

NODE_EXTRA_CA_CERTS="$CA_CERT" \
SSL_CERT_FILE="$CA_CERT" \
CURSOR_PRIVATE_INFERENCE_CONFIG="$PRIVATE_INFERENCE_CONFIG" \
nohup "$APP_BIN" >"$LAUNCH_LOG" 2>&1 &

echo "已启动 Cursor Private Inference（未修改 app）"
echo "  backend 代理：http://127.0.0.1:${ACTUAL_PROXY_PORT}"
echo "  私有推理配置：$PRIVATE_INFERENCE_CONFIG"
echo "  启动日志：$LAUNCH_LOG"
echo "验证：插件日志应出现 POST /aiserver.v1.PrivateInferenceService/AdmitRun -> 200 (mock)。"
echo "回退：$0 --restore"
