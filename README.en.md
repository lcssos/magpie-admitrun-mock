# magpie-admitrun-mock

English | [中文](README.md)

A local magpie plugin that intercepts Cursor Private Inference 3.36.4 HTTPS traffic to `api2.cursor.sh` through a loopback MITM proxy, mocks `AdmitRun` / `ReportUsage`, and forwards all other requests directly.

**It does not modify the Cursor installation and does not depend on any external proxy.** The plugin reuses magpie's existing Bun plugin host process and starts no separate proxy process.

> For personal local experimentation only. The plugin mocks Cursor's server-side admission result; this carries terms-of-service and version-compatibility risks.

## How it works

```
Cursor Private Inference 3.36.4 (unmodified)
  Cursor user settings: http.proxy = http://127.0.0.1:3427
                        http.noProxy = localhost,127.0.0.1,::1,*.local
        │  Cursor's own HTTP(S) (Chromium + extension host) uses the plugin proxy
        ▼
magpie-admitrun-mock (runs in the existing magpie-bun plugin host)
  127.0.0.1:3427  HTTP CONNECT proxy
        ├─ CONNECT api2.cursor.sh:443
        │     → local TLS termination (api2.cursor.sh cert issued by plugin CA)
        │     → HTTP/2 or HTTP/1.1
        │         ├─ POST /aiserver.v1.PrivateInferenceService/AdmitRun → mock 200 proto
        │         ├─ POST /aiserver.v1.PrivateInferenceService/ReportUsage → mock 200 empty proto
        │         └─ other api2 paths → direct forward to https://api2.cursor.sh
        └─ CONNECT other hosts / other HTTP requests → direct TCP tunnel

Cursor's local model turns still go to
  private-inference.toml → magpie gateway 127.0.0.1:3425 (excluded via noProxy)
```

- `AdmitRunResponse` returns `usage_uuid` (protobuf field 1, length-delimited string, `0a 24 <36-byte UUID>`) and `prompt_model_metadata` (field 2). The latter contains `vendor=unknown`, `prompt_version=latest`, `persona=anonymous`, `self_identity_name=<request model_name>`, `agent_mode_configs` (agent/chat/plan/debug/triage/multitask), and `ask_question_config`. Without it Cursor's local loop fails with `Local loop cannot construct prompts for the resolved model: metadata-unavailable`. The Cursor client only strictly requires a non-empty `usage_uuid`.
- The Cursor client uses Connect unary with binary protobuf; responses must use `Content-Type: application/proto`, not JSON.
- The plugin listens on only one local port: `127.0.0.1:3427` (the MITM proxy).

## Environment and baseline

- Cursor Private Inference baseline: **3.36.4**, commit `5bc9968f8fd296fb222e9752a5194c9ae05aa760`
- Plugin host: `magpie-bun` (the existing magpie process)
- CA and leaf certificate directory: `~/.config/magpie/admitrun-mock` (private keys chmod 600)
- Disable Cursor auto-update (`"update.mode": "none"`) to avoid protocol or interception behavior changes on upgrade

## Project layout

- `index.mjs`: magpie plugin entry, exports `{ id, server }`, starts the 3427 MITM proxy
- `lib/config.mjs`: configuration parsing (port, apiHost, caDir)
- `lib/ca.mjs`: generates the plugin CA and an `api2.cursor.sh` leaf certificate via `openssl` (SAN `DNS:api2.cursor.sh`)
- `lib/proto.mjs`: `AdmitRunResponse` protobuf encoding and `AdmitRunRequest` parsing
- `lib/mitm-proxy.mjs`: 3427 CONNECT proxy, TLS/HTTP2 interception, mock and direct upstream forwarding
- `page/index.html`: magpie plugin page
- `scripts/init-ca.sh`: initializes the CA and leaf certificate
- `scripts/install-ca.sh`: adds the CA to the login keychain as a trusted root (`--uninstall` removes it)
- `scripts/launch-cursor.sh`: sets Cursor user `http.proxy`/`http.noProxy` and launches Cursor with the required environment (`--restore` reverts settings)
- `scripts/standalone.mjs`: runs the proxy standalone without magpie for debugging
- `config/private-inference.toml`: private-inference config template pointing at magpie
- `test/`: `bun test` unit tests

## Installation and usage

### 1. Load the magpie plugin

From the repository root:

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
```

Make sure the plugin is enabled. Once loaded, it listens on `127.0.0.1:3427` (MITM proxy). The CA and leaf certificate are generated automatically on first start, or manually:

```bash
./scripts/init-ca.sh
```

### 2. Trust the plugin CA (login keychain)

```bash
./scripts/install-ca.sh
```

This runs `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db ~/.config/magpie/admitrun-mock/ca.crt` and may prompt for keychain authorization. To uninstall:

```bash
./scripts/install-ca.sh --uninstall
```

### 3. Launch Cursor

```bash
./scripts/launch-cursor.sh
```

The script will:

- check the 3427 port and the login-keychain CA;
- back up and merge Cursor user settings `http.proxy=http://127.0.0.1:3427` and `http.noProxy=localhost,127.0.0.1,::1,*.local` (without modifying app files);
- copy the config template to `~/.config/magpie/private-inference.toml` if missing;
- launch Cursor with `NODE_EXTRA_CA_CERTS` and `CURSOR_PRIVATE_INFERENCE_CONFIG`; it does not set `HTTPS_PROXY`.

Revert Cursor user settings:

```bash
./scripts/launch-cursor.sh --restore
```

Override defaults with `APP_PATH`, `PROXY_PORT`, `CA_DIR`, and `SETTINGS_FILE`.

## Verification

### Unit tests

```bash
bun test
```

Covers protobuf encoding, CONNECT/TLS/HTTP2/HTTP1 mocks, non-mock api2 forwarding, direct tunneling for non-api2 hosts, upstream 502 handling, and that logs do not leak sensitive headers.

### Standalone proxy checks

```bash
# AdmitRun mock (HTTP/2)
curl -sS --proxy http://127.0.0.1:3427 \
  --cacert ~/.config/magpie/admitrun-mock/ca.crt --http2 \
  -X POST https://api2.cursor.sh/aiserver.v1.PrivateInferenceService/AdmitRun \
  -H 'Content-Type: application/proto' --data-binary '' | xxd

# Non-mock api2 path forwarding
curl -sS --proxy http://127.0.0.1:3427 \
  --cacert ~/.config/magpie/admitrun-mock/ca.crt --http2 \
  https://api2.cursor.sh/ | head -c 120

# Non-api2 host direct tunnel (verified with system CA)
curl -sS --proxy http://127.0.0.1:3427 --http2 https://api3.cursor.sh/ -o /dev/null -w '%{http_code}\n'
```

Expected: AdmitRun returns 200, with the first 38 bytes of the body being `0a 24 <36-byte UUID>` followed by `prompt_model_metadata` (total length greater than 38); `api2.cursor.sh/` returns the real upstream content; `api3.cursor.sh` is reached via a direct tunnel.

### Cursor end-to-end

1. Confirm the app is unmodified (the `out/main.js` hash matches the original 3.36.4 installation).
2. Confirm the plugin code and config have no external proxy dependency.
3. After `./scripts/launch-cursor.sh`, the plugin log should contain:
   `[admitrun-mock] MITM POST /aiserver.v1.PrivateInferenceService/AdmitRun -> 200 (mock, usage_uuid=...)`
4. Send a message in Cursor using a local magpie model: there should be no `permission_denied`, and the request should reach the magpie gateway at `127.0.0.1:3425` and return normally.
5. Open account/settings to trigger control-plane requests: the plugin log should show `(proxy)` forwarding entries, and other hosts should show `CONNECT ... -> tunnel (direct)`.

### Standalone debugging

```bash
PROXY_PORT=3427 bun scripts/standalone.mjs
```

## Known limitations and risks

- TLS interception and local CA trust are invasive. The CA private key lives only in `~/.config/magpie/admitrun-mock` (chmod 600); remove keychain trust when uninstalling. There are terms-of-service and compliance risks.
- Traffic to hosts other than `api2.cursor.sh` is passed through directly; if a Cursor host/feature needs an external proxy to be reachable, evaluate it separately rather than making the plugin depend on an external proxy.
- If Cursor's user setting `http.proxy` does not cover some extension-host requests, an additional launch-environment fallback may be needed (it is inherited by child processes; verify the impact).
- HTTP/2 bidirectional/streaming RPCs and WebSocket upgrades on `api2.cursor.sh` need complete forwarding; the current implementation supports HTTP/2 and HTTP/1.1 regular request forwarding.
- CA/leaf certificates expire and must be regenerated and re-trusted; after a Cursor upgrade, re-check `PrivateInferenceService` host, TLS/ALPN, and CA trust behavior.
- Adds local port 3427 (plus an internal ephemeral TLS listener), all inside the existing magpie-bun plugin host; no new proxy process is started.
