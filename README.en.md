# magpie-admitrun-mock

English | [中文](README.md)

A local magpie plugin that intercepts Cursor Private Inference 3.36.4 HTTPS traffic to `api2.cursor.sh` through a loopback MITM proxy, mocks `AdmitRun` / `ReportUsage`, and forwards all other requests directly.

After the plugin loads, it automatically configures Cursor's proxy, CA, and private-inference settings. You can then launch Cursor Private Inference directly from the app icon, `open -na`, or the magpie agent launch command without any extra arguments.

**It does not modify the Cursor installation and does not occupy Cursor/VS Code's `http.proxy` setting.** The proxy uses the `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` environment variables. The plugin reuses magpie's existing Bun plugin host and starts no separate proxy process.

> For personal local experimentation only. The plugin mocks Cursor's server-side admission result; this carries terms-of-service and version-compatibility risks.

## How it works

```
Cursor Private Inference 3.36.4 (unmodified)
  launchd env: HTTPS_PROXY / HTTP_PROXY = http://127.0.0.1:3427
               NO_PROXY = localhost,127.0.0.1,::1,*.local
               NODE_EXTRA_CA_CERTS = ~/.config/magpie/admitrun-mock/ca.crt
               CURSOR_PRIVATE_INFERENCE_CONFIG = ~/.config/magpie/private-inference.toml
        │  Cursor HTTP(S) (Chromium + extension host) uses the plugin proxy
        ▼
magpie-admitrun-mock (runs in the existing magpie-bun plugin host)
  127.0.0.1:3427  HTTP CONNECT proxy
        ├─ CONNECT api2.cursor.sh:443
        │     → local TLS termination (api2.cursor.sh cert issued by plugin CA)
        │     → HTTP/2 or HTTP/1.1
        │         ├─ POST /aiserver.v1.PrivateInferenceService/AdmitRun → mock 200 proto
        │         ├─ POST /aiserver.v1.PrivateInferenceService/ReportUsage → mock 200 empty proto
        │         └─ other api2 paths → direct forward to https://api2.cursor.sh
        └─ CONNECT other hosts / other HTTP requests → direct, or the optional generic upstreamProxy option

Cursor's local model turns still go to
  private-inference.toml → magpie gateway 127.0.0.1:3425 (excluded via NO_PROXY)
```

- `AdmitRunResponse` returns `usage_uuid` (protobuf field 1, length-delimited string, `0a 24 <36-byte UUID>`) and `prompt_model_metadata` (field 2). The latter contains `vendor=unknown`, `prompt_version=latest`, `persona=anonymous`, `self_identity_name=<request model_name>`, `agent_mode_configs`, and `ask_question_config`; without it Cursor's local loop fails with `Local loop cannot construct prompts for the resolved model: metadata-unavailable`.
- The Cursor client uses Connect unary with binary protobuf; responses must use `Content-Type: application/proto`.
- The plugin listens on only one local port: `127.0.0.1:3427`.

## Automatic plugin configuration

When the plugin's `server` hook starts the 3427 proxy, it automatically and idempotently configures the following (failures are logged and do not destroy existing files):

1. **Certificates and CA trust**
   - Generates the plugin CA and `api2.cursor.sh` leaf certificate in `~/.config/magpie/admitrun-mock/`.
   - Verifies trust with `security verify-cert`; if not trusted, runs `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db <ca.crt>` (a keychain authorization prompt may appear).
2. **Legacy proxy setting cleanup (no longer writes `http.proxy`)**
   - If Cursor user settings still contain the previous plugin-written `http.proxy=http://127.0.0.1:3427` or matching `http.noProxy`, they are removed automatically; user-defined proxy values and other settings are preserved.
   - The plugin does not modify `http.proxy` / `http.noProxy` anymore, leaving them free for other features.
3. **Persistent environment variables**
   - Generates `~/.config/magpie/admitrun-mock/set-cursor-env.sh`, which dynamically reads `CURSOR_LOCAL_AGENT_API_KEY` from `~/.config/magpie/cursor-local.env` (never prints the key).
   - Writes and loads `~/Library/LaunchAgents/com.magpie.admitrun-mock.env.plist` and runs the environment script immediately to set via `launchctl setenv`:
     - `HTTPS_PROXY=http://127.0.0.1:3427`
     - `HTTP_PROXY=http://127.0.0.1:3427`
     - `NO_PROXY=localhost,127.0.0.1,::1,*.local`
     - `NODE_EXTRA_CA_CERTS=<ca.crt>`
     - `CURSOR_PRIVATE_INFERENCE_CONFIG=~/.config/magpie/private-inference.toml`
     - `CURSOR_LOCAL_AGENT_API_KEY=<magpie local gateway key>`
4. **Private-inference config**
   - Creates `~/.config/magpie/private-inference.toml` pointing at `http://127.0.0.1:3425/v1` if missing; preserves any existing user content.
5. **Status**
   - Integration results are saved in `~/.config/magpie/admitrun-mock/state.json` under `integration` (no plaintext key).

## Environment and baseline

- Cursor Private Inference baseline: **3.36.4**, commit `5bc9968f8fd296fb222e9752a5194c9ae05aa760`
- Plugin host: `magpie-bun` (the existing magpie process)
- CA and leaf certificate directory: `~/.config/magpie/admitrun-mock` (private keys chmod 600)
- It is recommended to disable Cursor auto-update (`"update.mode": "none"`)

## Project layout

- `index.mjs`: magpie plugin entry, exports `{ id, server }`, starts the 3427 MITM proxy and triggers automatic integration
- `lib/config.mjs`: configuration parsing (port, apiHost, caDir, manageEnvironment, upstreamProxy)
- `lib/ca.mjs`: generates the plugin CA and `api2.cursor.sh` leaf certificate via `openssl`
- `lib/proto.mjs`: `AdmitRunResponse` protobuf encoding and `AdmitRunRequest` parsing
- `lib/mitm-proxy.mjs`: 3427 CONNECT proxy, TLS/HTTP2 interception, mock and upstream forwarding
- `lib/integration.mjs`: automatic CA trust, legacy settings cleanup, LaunchAgent and environment setup
- `page/index.html`: magpie plugin page
- `config/private-inference.toml`: private-inference config template pointing at magpie
- `scripts/init-ca.sh`, `scripts/install-ca.sh`, `scripts/launch-cursor.sh`: optional debugging/emergency scripts (not required in the main flow)
- `test/`: `bun test` unit tests

## Installation and launch

### 1. Install and enable the plugin

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
```

Make sure the plugin is enabled (magpie's Plugins page or `magpie plugin list`). After it starts, it automatically performs the configuration above and listens on `127.0.0.1:3427`.

### 2. Apply the environment

- **First install**: quit and restart magpie once so magpie itself and its agent child processes inherit the new launchd environment; then launch Cursor Private Inference directly.
- **If Cursor is already running**: quit and reopen it (app icon, `open -na "/Applications/Cursor Private Inference.app"`, or the magpie agent launch command all work with no extra arguments).
- If a keychain authorization prompt appears during the first setup, allow the plugin CA trust.

### 3. Coexisting with other proxies

- The plugin does not occupy `http.proxy` / `http.noProxy`; other Cursor/VS Code extensions can still use those settings for their own proxies.
- Note that Cursor's main process/extension host prefers a non-empty `http.proxy` setting over environment variables; setting a global non-empty `http.proxy` for the whole app will override the plugin's environment proxy and break AdmitRun interception. Avoid a global override, or use a separate proxy configuration for those features.
- To route non-`api2.cursor.sh` traffic handled by the plugin through another upstream proxy, configure the generic `upstreamProxy` plugin option (for example `http://127.0.0.1:8080`; empty by default = direct):
  ```bash
  /Applications/magpie.app/Contents/MacOS/magpie plugin options <plugin-name> '{"upstreamProxy":"http://127.0.0.1:8080"}'
  ```
- Set `"manageEnvironment": false` to disable automatic LaunchAgent/environment management (legacy setting cleanup and private-inference config remain).

## Verification

### Unit tests

```bash
bun test
```

Covers protobuf, CONNECT/TLS/HTTP2/HTTP1 mock, non-mock api2 forwarding, non-api2 direct/upstream tunneling, 502 handling, settings cleanup, environment script and LaunchAgent generation.

### Check automatic configuration

```bash
launchctl getenv HTTPS_PROXY
launchctl getenv HTTP_PROXY
launchctl getenv NO_PROXY
launchctl getenv NODE_EXTRA_CA_CERTS
launchctl getenv CURSOR_PRIVATE_INFERENCE_CONFIG
cat ~/.config/magpie/admitrun-mock/state.json
```

Expected: `HTTPS_PROXY=http://127.0.0.1:3427`; `integration.envApplied`, `integration.launchAgentLoaded`, and `integration.caTrusted` are `true` in `state.json`.

### Cursor end-to-end

1. Confirm the app is unmodified (the `out/main.js` hash matches the original 3.36.4 installation).
2. Confirm Cursor user `settings.json` has no `http.proxy` / `http.noProxy` written by this plugin.
3. Launch Cursor directly from the app icon / `open -na` / magpie agent (no arguments, no manual environment variables).
4. The Cursor Agent Host log should show:
   - `Private inference config: ~/.config/magpie/private-inference.toml (env)`
   - `Private inference gateway answered; construction active (... models on http://127.0.0.1:3425/v1 ...)`
5. The plugin log should show `AdmitRun -> 200 (mock)`, `ReportUsage -> 200 (mock)`, and `(proxy)` forwarding entries; the Agent Host log should have no `permission_denied`.
6. Send a message in Cursor using a local magpie model; the request should reach the magpie gateway and return normally.

### Standalone debugging (optional)

```bash
# Start only the proxy (without the magpie plugin host)
PROXY_PORT=3427 bun scripts/standalone.mjs

# One-shot debug launcher (sets temporary environment, no persistent changes)
./scripts/launch-cursor.sh
```

## Uninstall and rollback

After disabling the magpie plugin, run:

```bash
./scripts/launch-cursor.sh --restore
./scripts/install-ca.sh --uninstall
```

`--restore` removes the LaunchAgent, environment script, `launchctl` variables, and legacy `http.proxy` values. You can then delete `~/.config/magpie/admitrun-mock` and `~/.config/magpie/private-inference.toml` if no longer needed.

## Known limitations and risks

- `HTTPS_PROXY`/`HTTP_PROXY` environment variables affect Cursor and its child processes (such as MCP servers); configure the plugin's `upstreamProxy` option or `manageEnvironment: false` if you need different behavior.
- An already-running magpie process does not gain the new launchd environment automatically after first install; restart magpie once. From the next login, the LaunchAgent provides it automatically.
- Automatically modifying Cursor user settings (only removing legacy proxy keys), login keychain trust, the LaunchAgent, and user launchctl environment is local integration behavior; clean up as described above when uninstalling.
- TLS interception and local CA trust are invasive; terms-of-service and version-compatibility risks apply.
- Cursor upgrades may change the `PrivateInferenceService` host, TLS/ALPN, configuration keys, or environment-variable precedence; re-verify after upgrading.
