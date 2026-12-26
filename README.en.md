# magpie-admitrun-mock

English | [中文](README.md)

A local magpie plugin that intercepts Cursor Private Inference 3.36.4 HTTPS traffic to `api2.cursor.sh` through a loopback MITM proxy, mocks `AdmitRun` / `ReportUsage`, and forwards all other requests directly.

After the plugin loads, it automatically configures Cursor's proxy, CA, and private-inference settings. You can then launch Cursor Private Inference directly from the app icon, `open -na`, or the magpie agent launch command without any extra arguments.

**It does not modify the Cursor installation; the plugin owns Cursor Private Inference's `http.proxy` / `https.proxy` user settings** (writes `http://127.0.0.1:3427`, backs up the settings and records previous values on first takeover, restores on disable/uninstall). The proxy also uses the `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` environment variables for child processes. The plugin reuses magpie's existing Bun plugin host and starts no separate proxy process.

> For personal local experimentation only. The plugin mocks Cursor's server-side admission result; this carries terms-of-service and version-compatibility risks.

## How it works

```
Cursor Private Inference 3.36.4 (unmodified)
  Cursor user settings: http.proxy / https.proxy = http://127.0.0.1:3427 (owned by plugin)
  launchd env: HTTP_PROXY / HTTPS_PROXY are not set (proxy only via Cursor user settings)
               NO_PROXY = localhost,127.0.0.1,::1,*.local
               NODE_EXTRA_CA_CERTS = ~/.config/magpie/admitrun-mock/ca.crt
               CURSOR_PRIVATE_INFERENCE_CONFIG = ~/.config/magpie/private-inference.toml
               CURSOR_LOCAL_AGENT_BASE_URL = http://127.0.0.1:3425/v1
               CURSOR_LOCAL_AGENT_API_KEY = <magpie local gateway key>
        │  Cursor HTTP(S) (Chromium + extension host) uses the plugin proxy
        ▼
magpie-admitrun-mock (runs in the existing magpie-bun plugin host)
  127.0.0.1:3427  HTTP CONNECT proxy
        ├─ CONNECT api2.cursor.sh:443
        │     → local TLS termination (api2.cursor.sh cert issued by plugin CA)
        │     → HTTP/2 or HTTP/1.1
        │         ├─ POST /aiserver.v1.PrivateInferenceService/AdmitRun → mock 200 proto
        │         ├─ POST /aiserver.v1.PrivateInferenceService/ReportUsage → mock 200 empty proto
        │         └─ other api2 paths → forwarded to https://api2.cursor.sh via the upstream proxy
        └─ CONNECT other hosts / other HTTP requests → forwarded via the same upstream proxy (direct if none)
           upstream proxy: options.upstreamProxy wins; otherwise inherits magpie's proxy setting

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
2. **Owns Cursor's `http.proxy` / `https.proxy`**
   - Before first takeover, backs up `~/Library/Application Support/Cursor Private Inference/User/settings.json` as `settings.json.magpie-admitrun-mock.bak` and records the original values of both keys (absent keys are marked absent) in `~/.config/magpie/admitrun-mock/cursor-proxy-ownership.json`; `state.json`'s `integration.cursorProxy` contains a summary.
   - Writes `http.proxy` and `https.proxy` as `http://127.0.0.1:3427` (Cursor's main process/extension host prefers these settings over environment variables). Repeated starts are idempotent and keep only the first-recorded original values; if the user edits them meanwhile, the plugin reclaims them.
   - On disable/uninstall, restores original values only when the current value is still the plugin-written one (deletes keys that were originally absent); if the user changed a value to something else, it is left untouched and the skip is logged.
   - Legacy `http.noProxy` written by the old plugin is still cleaned up; user-defined proxy values and other settings are preserved.
3. **Persistent environment variables**
   - Generates `~/.config/magpie/admitrun-mock/set-cursor-env.sh`, which dynamically reads `CURSOR_LOCAL_AGENT_BASE_URL` and `CURSOR_LOCAL_AGENT_API_KEY` from `~/.config/magpie/cursor-local.env` (never prints the key).
   - Writes and loads `~/Library/LaunchAgents/com.magpie.admitrun-mock.env.plist` and runs the environment script immediately to set via `launchctl setenv`:
     - `NO_PROXY=localhost,127.0.0.1,::1,*.local`
     - `NODE_EXTRA_CA_CERTS=<ca.crt>`
     - `CURSOR_PRIVATE_INFERENCE_CONFIG=~/.config/magpie/private-inference.toml`
     - `CURSOR_LOCAL_AGENT_BASE_URL=http://127.0.0.1:3425/v1`
     - `CURSOR_LOCAL_AGENT_API_KEY=<magpie local gateway key>`
   - It does **not** set `HTTP_PROXY` / `HTTPS_PROXY`: those enter the launchd user environment and are inherited by every GUI app. The environment script also runs `launchctl unsetenv HTTPS_PROXY` and `launchctl unsetenv HTTP_PROXY` to remove leftover values from older versions. Cursor uses the proxy only through its `http.proxy` / `https.proxy` user settings.
4. **Private-inference config**
   - Creates `~/.config/magpie/private-inference.toml` pointing at `http://127.0.0.1:3425/v1` if missing; preserves any existing user content.
5. **Git commit message extension (fixes disabled Generate Commit Message under Private Inference)**
   - Cursor Private Inference 3.36.4 statically disables `commit-message` in the workbench (`Off under private inference`), independent of network/entitlement. The plugin installs its bundled local Cursor extension from `cursor-extension/` into `~/.cursor/extensions/magpie-local.magpie-git-commit-0.1.0/`.
   - The extension activates only in Cursor Private Inference and overrides `cursor.generateGitCommitMessage` (also exposing `magpieAdmitrunMock.generateGitCommitMessage`). When the Git input box's generate button is clicked, it reads the staged diff, calls the local magpie gateway `POST {base_url}/chat/completions`, and fills the SCM input box. Only the staged diff is sent to the local gateway, never to `api2.cursor.sh`.
   - By default the model is the first entry from `GET {base_url}/models`; set `magpieGitCommit.model` in Cursor settings to override.
   - Installation registers the extension in `~/.cursor/extensions/extensions.json` (backs up once as `extensions.json.magpie-admitrun-mock.bak`, touches only its own entry) and clears its own `.obsolete` marker; unchanged content is skipped, and an existing target is backed up to `*.bak.<timestamp>` before overwrite; ownership is recorded in `~/.config/magpie/admitrun-mock/cursor-extension-ownership.json`.
   - **Restart Cursor Private Inference once after install/update to load the extension.** The uninstall/restore script removes the extension and its `extensions.json` entry.
6. **Status**
   - Integration results are saved in `~/.config/magpie/admitrun-mock/state.json` under `integration` (no plaintext key), including `integration.gitCommitExtension` with install path, version, and manifest sync status.

## Environment and baseline

- Cursor Private Inference baseline: **3.36.4**, commit `5bc9968f8fd296fb222e9752a5194c9ae05aa760`
- Plugin host: `magpie-bun` (the existing magpie process)
- CA and leaf certificate directory: `~/.config/magpie/admitrun-mock` (private keys chmod 600)
- The plugin targets the 3.36.4 baseline; enabling Cursor auto-update may change `PrivateInferenceService`/configuration behavior after an upgrade—re-verify after upgrading (set `"update.mode": "none"` temporarily if needed)

## Project layout

- `index.mjs`: magpie plugin entry, exports `{ id, server }`, starts the 3427 MITM proxy and triggers automatic integration; stops the old instance before starting a new one when options change in the same host
- `lib/config.mjs`: configuration parsing (port, apiHost, caDir, manageEnvironment, manageGitCommitExtension, upstreamProxy; reads magpie's proxy setting when upstreamProxy is unset)
- `lib/ca.mjs`: generates the plugin CA and `api2.cursor.sh` leaf certificate via `openssl`
- `lib/proto.mjs`: `AdmitRunResponse` protobuf encoding and `AdmitRunRequest` parsing
- `lib/mitm-proxy.mjs`: 3427 CONNECT proxy, TLS/HTTP2 interception, mock and upstream forwarding (explicit upstream sockets / createConnection bypass host global proxies to avoid loops)
- `lib/integration.mjs`: automatic CA trust, owns/restores Cursor's `http.proxy`/`https.proxy`, installs/removes the local Git commit message extension, LaunchAgent and environment setup
- `cursor-extension/`: bundled local Cursor extension (`package.json`, `extension.js`, `lib/commit-message.cjs`) that works around the client-side Generate Commit Message gate under Private Inference
- `page/index.html`: magpie plugin page
- `config/private-inference.toml`: private-inference config template pointing at magpie
- `scripts/init-ca.sh`, `scripts/install-ca.sh`, `scripts/launch-cursor.sh`: optional debugging/emergency scripts (not required in the main flow)
- `test/`: `bun test` unit tests

## Installation and launch

### 1. Install and enable the plugin

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
```

Make sure the plugin is enabled (magpie's Plugins page or `magpie plugin list`). After it starts, it automatically performs the configuration above and listens on `127.0.0.1:3427`, and installs/updates the local Git commit message extension (restart Cursor Private Inference once after installing or updating it to load the extension).

### 2. Apply the environment

- **First install**: quit and restart magpie once so magpie itself and its agent child processes inherit the new launchd environment; then launch Cursor Private Inference directly.
- **If Cursor is already running**: quit and reopen it (app icon, `open -na "/Applications/Cursor Private Inference.app"`, or the magpie agent launch command all work with no extra arguments).
- If a keychain authorization prompt appears during the first setup, allow the plugin CA trust.

### 3. Coexisting with other proxies

- The plugin exclusively owns Cursor Private Inference's `http.proxy` / `https.proxy` (writes `http://127.0.0.1:3427`); other extensions needing their own proxy should use their own settings rather than overriding these global keys.
- To route all traffic handled by the plugin (both api2 upstream and non-api2 tunnels) through another upstream proxy, configure `upstreamProxy` explicitly; when unset or empty it automatically inherits magpie's `proxy` setting in `~/.config/magpie/settings.json`; explicit `"direct"` / `"none"` / `false` forces direct; values pointing back to the plugin's own port (`http://127.0.0.1:3427`) are ignored to avoid loops:
  ```bash
  /Applications/magpie.app/Contents/MacOS/magpie plugin options <plugin-name> '{"upstreamProxy":"http://127.0.0.1:8080"}'
  ```
- Plugin upstream connections use explicit sockets / `createConnection` and ignore process-environment proxies; even if magpie inherits launchd `HTTPS_PROXY=http://127.0.0.1:3427` after restart, its upstream requests cannot loop back into the plugin.
- Set `"manageEnvironment": false` to disable automatic LaunchAgent/environment management (Cursor's `http.proxy`/`https.proxy` ownership and private-inference config remain).
- Set `"manageGitCommitExtension": false` to skip installing/maintaining the local Git commit message extension.
- The Git commit message extension sends only the staged diff to the local magpie gateway configured in `private-inference.toml` (default `http://127.0.0.1:3425/v1`) and uses a gateway model; it does not contact `api2.cursor.sh`.

## Verification

### Unit tests

```bash
bun test
```

Covers protobuf, CONNECT/TLS/HTTP2/HTTP1 mock, non-mock api2 forwarding (including H2/H1 via upstreamProxy), non-api2 direct/upstream tunneling, loop avoidance, busy-port retry/cleanup, 502 handling, Cursor proxy settings ownership/restore, Git commit message extension core (config parsing/prompt/gateway request/errors) and extension install/manifest/remove, environment script and LaunchAgent generation.

### Check automatic configuration

```bash
launchctl getenv HTTPS_PROXY
launchctl getenv HTTP_PROXY
launchctl getenv NO_PROXY
launchctl getenv NODE_EXTRA_CA_CERTS
launchctl getenv CURSOR_PRIVATE_INFERENCE_CONFIG
launchctl getenv CURSOR_LOCAL_AGENT_BASE_URL
cat ~/.config/magpie/admitrun-mock/state.json
```

Expected: `HTTPS_PROXY` / `HTTP_PROXY` are empty (not set; Cursor's proxy lives in its `http.proxy` / `https.proxy` user settings), `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `CURSOR_PRIVATE_INFERENCE_CONFIG`, `CURSOR_LOCAL_AGENT_BASE_URL`, and `CURSOR_LOCAL_AGENT_API_KEY` are set; `integration.envApplied`, `integration.launchAgentLoaded`, and `integration.caTrusted` are `true` in `state.json`, `integration.cursorProxy.active` is `true`, and the backup path and previous values are recorded; `integration.gitCommitExtension.installed` is `true` and `~/.cursor/extensions/extensions.json` contains the `magpie-local.magpie-git-commit` entry.

### Cursor end-to-end

1. Confirm the app is unmodified (the `out/main.js` hash matches the original 3.36.4 installation).
2. Confirm Cursor user `settings.json` has `http.proxy` / `https.proxy` set to `http://127.0.0.1:3427` by the plugin and the backup `settings.json.magpie-admitrun-mock.bak` exists.
3. Launch Cursor directly from the app icon / `open -na` / magpie agent (no arguments, no manual environment variables).
4. The Cursor Agent Host log should show:
   - `Private inference config: ~/.config/magpie/private-inference.toml (env)`
   - `Private inference gateway answered; construction active (... models on http://127.0.0.1:3425/v1 ...)`
5. The plugin log should show `AdmitRun -> 200 (mock)`, `ReportUsage -> 200 (mock)`, and `(proxy)` forwarding entries; the Agent Host log should have no `permission_denied`.
6. Send a message in Cursor using a local magpie model; the request should reach the magpie gateway and return normally.
7. Stage changes in Git and click the generate button in the commit input box (or run “Generate Commit Message” from the command palette): it should no longer show `Off under private inference`, and the input box should be filled with a message generated by the local magpie gateway; the exthost log should show the extension activation and `registered override for cursor.generateGitCommitMessage`.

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

`--restore` removes the LaunchAgent, environment script, `launchctl` variables, and the local Git commit message extension installed by the plugin (removes `~/.cursor/extensions/magpie-local.magpie-git-commit-*` and its own `extensions.json` entry; other extensions are untouched), and restores Cursor's `http.proxy` / `https.proxy` from the values recorded by the plugin (keys that were absent are deleted; values the user changed to something else are kept; the backup file is left untouched). You can then delete `~/.config/magpie/admitrun-mock` and `~/.config/magpie/private-inference.toml` if no longer needed.

## Known limitations and risks

- The plugin provides Cursor's variables through launchd user environment variables (`NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `CURSOR_PRIVATE_INFERENCE_CONFIG`, `CURSOR_LOCAL_AGENT_BASE_URL`, `CURSOR_LOCAL_AGENT_API_KEY`); other GUI apps inherit them too, and `NODE_EXTRA_CA_CERTS` makes other Node apps additionally trust the plugin CA. The plugin does **not** export `HTTP_PROXY` / `HTTPS_PROXY` (those would change every app's network proxy); Cursor uses the proxy only through its `http.proxy` / `https.proxy` user settings. The plugin's own outbound upstream can be configured via `upstreamProxy` (or magpie's `proxy` setting when unset), or set `manageEnvironment: false` to opt out of environment management altogether.
- An already-running magpie process does not gain the new launchd environment automatically after first install; restart magpie once. From the next login, the LaunchAgent provides it automatically. If your network needs a proxy for outbound traffic, set magpie's `proxy` setting or the plugin's `upstreamProxy` explicitly.
- Automatically modifying Cursor user settings (owning `http.proxy`/`https.proxy` after backup and previous-value recording), installing the local extension and registering it in `extensions.json`, login keychain trust, the LaunchAgent, and user launchctl environment is local integration behavior; clean up as described above when uninstalling.
- The Git commit message extension depends on Cursor's built-in command ID `cursor.generateGitCommitMessage` and the `vscode.git` API; if a Cursor upgrade renames or changes them it needs re-adaptation. The extension only overrides the command and does not modify Cursor.app files.
- TLS interception and local CA trust are invasive; terms-of-service and version-compatibility risks apply.
- Cursor upgrades may change the `PrivateInferenceService` host, TLS/ALPN, configuration keys, or environment-variable precedence; re-verify after upgrading.
