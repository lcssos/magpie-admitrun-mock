#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CA_DIR="${CA_DIR:-$HOME/.config/magpie/admitrun-mock}"
API_HOST="${API_HOST:-api2.cursor.sh}"
export CA_DIR API_HOST

cd "$PROJECT_DIR"
bun -e '
import { ensureCertificates } from "./lib/ca.mjs";
const c = ensureCertificates({
  caDir: process.env.CA_DIR,
  apiHost: process.env.API_HOST,
  log: console.log,
});
console.log("CA certificate:", c.caCertPath);
console.log("Leaf certificate:", c.leafCertPath);
console.log("CA private key:", c.caKeyPath);
'
