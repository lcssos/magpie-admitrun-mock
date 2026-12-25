#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CA_DIR="${CA_DIR:-$HOME/.config/magpie/admitrun-mock}"
CA_CERT="$CA_DIR/ca.crt"
KEYCHAIN="${KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"

if [ "${1:-}" = "--uninstall" ]; then
  security remove-trusted-cert -d "$CA_CERT" 2>/dev/null || true
  security delete-certificate -c "Magpie AdmitRun Mock CA" "$KEYCHAIN" 2>/dev/null || true
  echo "已移除登录钥匙串中的 Magpie AdmitRun Mock CA（如仍提示信任，请在钥匙串访问中手动删除）。"
  exit 0
fi

if [ ! -f "$CA_CERT" ]; then
  "$PROJECT_DIR/scripts/init-ca.sh"
fi

if security find-certificate -c "Magpie AdmitRun Mock CA" "$KEYCHAIN" >/dev/null 2>&1; then
  echo "登录钥匙串中已存在 Magpie AdmitRun Mock CA：$KEYCHAIN"
  exit 0
fi

echo "正在把 CA 加入登录钥匙串并设为受信任根证书（可能弹出钥匙串授权确认）..."
security add-trusted-cert -r trustRoot -k "$KEYCHAIN" "$CA_CERT"
echo "已信任 CA：$CA_CERT"
echo "卸载：$0 --uninstall"
