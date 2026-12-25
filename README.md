# magpie-admitrun-mock

[English](README.en.md) | 中文

一个本地 magpie 插件：通过本地回环 MITM 代理拦截 Cursor Private Inference 3.36.4 发往 `api2.cursor.sh` 的 HTTPS 流量，mock `AdmitRun` / `ReportUsage`，其余请求直接转发。

插件加载后会自动完成 Cursor 所需的代理、CA 与私有推理配置，随后直接从应用图标、`open -na` 或 magpie agent 的启动命令启动 Cursor Private Inference 即可生效。

**不修改 Cursor 安装文件，也不占用 Cursor/VS Code 的 `http.proxy` 设置**。代理走 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 环境变量，插件复用 magpie 已有的 Bun 插件宿主进程，不启动独立代理进程。

> 仅用于本机个人实验。该插件模拟的是 Cursor 服务端的准入结果，存在服务条款与版本变更风险。

## 原理

```
Cursor Private Inference 3.36.4（未修改）
  launchd 环境：HTTPS_PROXY / HTTP_PROXY = http://127.0.0.1:3427
                NO_PROXY = localhost,127.0.0.1,::1,*.local
                NODE_EXTRA_CA_CERTS = ~/.config/magpie/admitrun-mock/ca.crt
                CURSOR_PRIVATE_INFERENCE_CONFIG = ~/.config/magpie/private-inference.toml
        │  Cursor 自身 HTTP(S)（Chromium + extension host）走插件代理
        ▼
magpie-admitrun-mock（运行在现有 magpie-bun 插件宿主）
  127.0.0.1:3427  HTTP CONNECT 代理
        ├─ CONNECT api2.cursor.sh:443
        │     → 本地 TLS 终止（插件 CA 签发的 api2.cursor.sh 证书）
        │     → HTTP/2 或 HTTP/1.1
        │         ├─ POST /aiserver.v1.PrivateInferenceService/AdmitRun → mock 200 proto
        │         ├─ POST /aiserver.v1.PrivateInferenceService/ReportUsage → mock 200 空 proto
        │         └─ 其他 api2 路径 → 直连 https://api2.cursor.sh 转发
        └─ CONNECT 其他 host / 其他 HTTP 请求 → 直连目标（或插件 options 配置的通用 upstreamProxy）

Cursor 本地模型对话仍走
  private-inference.toml → magpie gateway 127.0.0.1:3425（noProxy 排除）
```

- `AdmitRunResponse` 返回 `usage_uuid`（protobuf field 1，length-delimited string，`0a 24 <36 字节 UUID>`）和 `prompt_model_metadata`（field 2）：后者包含 `vendor=unknown`、`prompt_version=latest`、`persona=anonymous`、`self_identity_name=<请求的 model_name>`、`agent_mode_configs` 与 `ask_question_config`；否则 Cursor local loop 会报 `Local loop cannot construct prompts for the resolved model: metadata-unavailable`。
- Cursor 客户端使用 Connect unary + 二进制 protobuf，响应必须为 `Content-Type: application/proto`。
- 插件只监听 `127.0.0.1:3427` 一个本地端口。

## 插件自动配置

插件 `server` hook 启动 3427 代理时会自动、幂等完成以下配置（所有失败只记录日志，不破坏已有文件）：

1. **证书与 CA 信任**
   - 在 `~/.config/magpie/admitrun-mock/` 生成插件 CA 与 `api2.cursor.sh` 叶子证书。
   - 通过 `security verify-cert` 校验信任；未信任时自动执行
     `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db <ca.crt>`（可能弹出钥匙串授权确认）。
2. **清理旧代理设置（不再写入 `http.proxy`）**
   - 如 Cursor 用户设置中存在旧版本插件写入的 `http.proxy=http://127.0.0.1:3427` 或对应 `http.noProxy`，自动移除；用户自己设置的其他代理值/其他设置原样保留。
   - 后续不再修改 `http.proxy` / `http.noProxy`，留给其他功能自由使用。
3. **持久化环境变量**
   - 生成 `~/.config/magpie/admitrun-mock/set-cursor-env.sh`，动态读取 `~/.config/magpie/cursor-local.env` 中的 `CURSOR_LOCAL_AGENT_API_KEY`（不打印 key）。
   - 插件写入并加载 `~/Library/LaunchAgents/com.magpie.admitrun-mock.env.plist`，同时立即执行环境脚本，通过 `launchctl setenv` 设置：
     - `HTTPS_PROXY=http://127.0.0.1:3427`
     - `HTTP_PROXY=http://127.0.0.1:3427`
     - `NO_PROXY=localhost,127.0.0.1,::1,*.local`
     - `NODE_EXTRA_CA_CERTS=<ca.crt>`
     - `CURSOR_PRIVATE_INFERENCE_CONFIG=~/.config/magpie/private-inference.toml`
     - `CURSOR_LOCAL_AGENT_API_KEY=<magpie local gateway key>`
4. **私有推理配置**
   - 如 `~/.config/magpie/private-inference.toml` 不存在，自动写入指向 `http://127.0.0.1:3425/v1` 的 magpie 配置；已存在则保留用户内容。
5. **写入状态**
   - 配置结果记录在 `~/.config/magpie/admitrun-mock/state.json` 的 `integration` 字段（不含 key 明文）。

## 环境与基线

- Cursor Private Inference 基线：**3.36.4**，commit `5bc9968f8fd296fb222e9752a5194c9ae05aa760`
- 插件宿主：`magpie-bun`（magpie 现有进程）
- CA 与叶子证书目录：`~/.config/magpie/admitrun-mock`（私钥 chmod 600）
- 建议关闭 Cursor 自动更新（`"update.mode": "none"`）

## 文件结构

- `index.mjs`：magpie 插件入口，导出 `{ id, server }`，启动 3427 MITM 代理并调用自动配置
- `lib/config.mjs`：配置解析（端口、apiHost、caDir、manageEnvironment、upstreamProxy）
- `lib/ca.mjs`：使用 `openssl` 生成插件 CA 与 `api2.cursor.sh` 叶子证书
- `lib/proto.mjs`：`AdmitRunResponse` protobuf 编码与 `AdmitRunRequest` 解析
- `lib/mitm-proxy.mjs`：3427 CONNECT 代理、TLS/HTTP2 拦截、mock 与上游转发
- `lib/integration.mjs`：自动配置 CA 信任、清理旧设置、生成/加载 LaunchAgent 与环境变量
- `page/index.html`：magpie 插件说明页
- `config/private-inference.toml`：指向 magpie 的私有推理配置模板
- `scripts/init-ca.sh`、`scripts/install-ca.sh`、`scripts/launch-cursor.sh`：可选调试/应急脚本（主流程不依赖）
- `test/`：`bun test` 单元测试

## 安装与启动

### 1. 安装并启用插件

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
```

确认插件已启用（magpie 的 Plugins 页面或 `magpie plugin list`）。插件启动后自动完成上述配置并监听 `127.0.0.1:3427`。

### 2. 让环境生效

- **首次安装后**：先退出并重新启动一次 magpie，让 magpie 自身及其 agent 子进程继承新的 launchd 环境变量；然后直接启动 Cursor Private Inference。
- **Cursor 已运行时**：直接退出后重新打开（应用图标、`open -na "/Applications/Cursor Private Inference.app"` 或 magpie agent 的启动命令均可，无需任何额外参数）。
- 首次配置若弹出钥匙串授权，请允许插件 CA 信任。

### 3. 与其他代理共存

- 插件不占用 `http.proxy` / `http.noProxy`，Cursor/VS Code 的其他扩展仍可在自己的设置中使用这些代理配置。
- 注意 Cursor 主进程/extension host 优先读取 `http.proxy` 设置而非环境变量；如果其他功能为整个 Cursor 设置了非空的 `http.proxy`，会覆盖本插件的环境代理并使 AdmitRun 拦截失效，请按需避免全局覆盖或为对应功能使用独立代理配置。
- 需要让被插件接管的非 `api2.cursor.sh` 流量走其他上游代理时，可在插件 options 配置通用 `upstreamProxy`（如 `http://127.0.0.1:8080`，默认空=直连）：
  ```bash
  /Applications/magpie.app/Contents/MacOS/magpie plugin options <插件名> '{"upstreamProxy":"http://127.0.0.1:8080"}'
  ```
- 可设置 `"manageEnvironment": false` 关闭插件对 LaunchAgent/环境变量的自动管理（仅保留清理旧设置与私有配置）。

## 验证

### 单元测试

```bash
bun test
```

覆盖 protobuf、CONNECT/TLS/HTTP2/HTTP1 mock、非 mock api2 转发、非 api2 隧道/上游转发、502、设置清理、环境脚本与 LaunchAgent 生成。

### 检查自动配置结果

```bash
launchctl getenv HTTPS_PROXY
launchctl getenv HTTP_PROXY
launchctl getenv NO_PROXY
launchctl getenv NODE_EXTRA_CA_CERTS
launchctl getenv CURSOR_PRIVATE_INFERENCE_CONFIG
cat ~/.config/magpie/admitrun-mock/state.json
```

期望 `HTTPS_PROXY=http://127.0.0.1:3427`，`state.json` 的 `integration.envApplied`、`integration.launchAgentLoaded`、`integration.caTrusted` 为 `true`。

### Cursor 端到端

1. 确认 app 未被修改（与原始 3.36.4 安装包对比 `out/main.js` 哈希一致）。
2. 确认 Cursor 用户 `settings.json` 中没有本插件设置的 `http.proxy` / `http.noProxy`。
3. 直接从应用图标 / `open -na` / magpie agent 启动 Cursor（不传参数、不手动设置环境变量）。
4. Cursor Agent Host 日志应出现：
   - `Private inference config: ~/.config/magpie/private-inference.toml (env)`
   - `Private inference gateway answered; construction active (... models on http://127.0.0.1:3425/v1 ...)`
5. 插件日志应出现 `AdmitRun -> 200 (mock)`、`ReportUsage -> 200 (mock)` 及 `(proxy)` 转发记录；Agent Host 日志无 `permission_denied`。
6. 在 Cursor 中用本地 magpie 模型发送对话，请求到达 magpie 网关并正常返回。

### 单独调试（可选）

```bash
# 仅启动代理（不运行 magpie 插件宿主）
PROXY_PORT=3427 bun scripts/standalone.mjs

# 调试用一次性启动器（设置临时环境，不改任何持久配置）
./scripts/launch-cursor.sh
```

## 卸载与回退

停用 magpie 插件后执行：

```bash
./scripts/launch-cursor.sh --restore
./scripts/install-ca.sh --uninstall
```

`--restore` 会清理 LaunchAgent、环境脚本、`launchctl` 环境变量以及旧的 `http.proxy` 设置；如不再需要可删除 `~/.config/magpie/admitrun-mock` 与 `~/.config/magpie/private-inference.toml`。

## 已知限制与风险

- `HTTPS_PROXY`/`HTTP_PROXY` 环境变量会影响 Cursor 及其子进程（如 MCP 子进程）的网络；可通过插件 `upstreamProxy` 配置上游或设置 `manageEnvironment: false` 手动控制。
- 首次安装后已运行的 magpie 进程不会自动获得新的 launchd 环境，需要重启一次 magpie；重启登录后由 LaunchAgent 自动提供。
- 自动修改 Cursor 用户设置（仅清理旧代理键）、登录钥匙串信任、LaunchAgent 与用户 launchctl 环境属于本地集成行为；卸载请按上节清理。
- TLS 拦截与本地 CA 信任具有侵入性；存在服务条款与版本变更风险。
- Cursor 升级可能改变 `PrivateInferenceService` host、TLS/ALPN、配置键或环境变量优先级；升级后需重新核对。
