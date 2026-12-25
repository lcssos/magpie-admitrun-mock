# magpie-admitrun-mock

[English](README.en.md) | 中文

一个本地 magpie 插件：通过本地回环 MITM 代理拦截 Cursor Private Inference 3.36.4 发往 `api2.cursor.sh` 的 HTTPS 流量，mock `AdmitRun` / `ReportUsage`，其余请求直接转发。

**不修改 Cursor 安装文件，也不依赖任何外部代理**。插件复用 magpie 已有的 Bun 插件宿主进程，不启动独立代理进程。

> 仅用于本机个人实验。该插件模拟的是 Cursor 服务端的准入结果，存在服务条款与版本变更风险。

## 原理

```
Cursor Private Inference 3.36.4（未修改）
  Cursor 用户设置：http.proxy = http://127.0.0.1:3427
                  http.noProxy = localhost,127.0.0.1,::1,*.local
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
        └─ CONNECT 其他 host / 其他 HTTP 请求 → 直连目标（纯 TCP 隧道）

Cursor 本地模型对话仍走
  private-inference.toml → magpie gateway 127.0.0.1:3425（noProxy 排除）
```

- `AdmitRunResponse` 返回 `usage_uuid`（protobuf field 1，length-delimited string，`0a 24 <36 字节 UUID>`）和 `prompt_model_metadata`（field 2）：后者包含 `vendor=unknown`、`prompt_version=latest`、`persona=anonymous`、`self_identity_name=<请求的 model_name>`、`agent_mode_configs`（agent/chat/plan/debug/triage/multitask）与 `ask_question_config`；否则 Cursor 的 local loop 会报 `Local loop cannot construct prompts for the resolved model: metadata-unavailable`。Cursor 客户端只硬性校验 `usage_uuid` 非空。
- Cursor 客户端使用 Connect unary + 二进制 protobuf，响应必须为 `Content-Type: application/proto`，不能返回 JSON。
- 插件只监听 `127.0.0.1:3427` 一个本地端口（MITM 代理）。

## 环境与基线

- Cursor Private Inference 基线：**3.36.4**，commit `5bc9968f8fd296fb222e9752a5194c9ae05aa760`
- 插件宿主：`magpie-bun`（magpie 现有进程）
- CA 与叶子证书目录：`~/.config/magpie/admitrun-mock`（私钥 chmod 600）
- 建议先关闭 Cursor 自动更新（`"update.mode": "none"`），避免版本升级改变协议或拦截行为

## 文件结构

- `index.mjs`：magpie 插件入口，导出 `{ id, server }`，启动 3427 MITM 代理
- `lib/config.mjs`：配置解析（端口、apiHost、caDir）
- `lib/ca.mjs`：使用 `openssl` 生成插件 CA 与 `api2.cursor.sh` 叶子证书（SAN `DNS:api2.cursor.sh`）
- `lib/proto.mjs`：`AdmitRunResponse` protobuf 编码与 `AdmitRunRequest` 解析
- `lib/mitm-proxy.mjs`：3427 CONNECT 代理、TLS/HTTP2 拦截、mock 与直连上游转发
- `page/index.html`：magpie 插件说明页
- `scripts/init-ca.sh`：初始化 CA 与叶子证书
- `scripts/install-ca.sh`：把 CA 加入登录钥匙串并设为受信任根证书（`--uninstall` 移除）
- `scripts/launch-cursor.sh`：设置 Cursor 用户 `http.proxy`/`http.noProxy` 并带环境启动 Cursor（`--restore` 回退）
- `scripts/standalone.mjs`：不依赖 magpie 单独启动代理，便于调试
- `config/private-inference.toml`：指向 magpie 的私有推理配置模板
- `test/`：`bun test` 单元测试

## 安装与使用

### 1. 加载 magpie 插件

在工程根目录执行：

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add "$(pwd)"
```

确认插件已启用；插件启动后会监听 `127.0.0.1:3427`（MITM 代理）。首次启动会自动生成 CA 与叶子证书，也可手动执行：

```bash
./scripts/init-ca.sh
```

### 2. 信任插件 CA（登录钥匙串）

```bash
./scripts/install-ca.sh
```

该命令会调用 `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db ~/.config/magpie/admitrun-mock/ca.crt`，可能弹出钥匙串授权确认。卸载：

```bash
./scripts/install-ca.sh --uninstall
```

### 3. 启动 Cursor

```bash
./scripts/launch-cursor.sh
```

脚本会：

- 检查 3427 端口与登录钥匙串 CA；
- 备份并合并 Cursor 用户设置 `http.proxy=http://127.0.0.1:3427`、`http.noProxy=localhost,127.0.0.1,::1,*.local`（不修改 app 文件）；
- 如缺少 `~/.config/magpie/private-inference.toml`，从模板复制；
- 带 `NODE_EXTRA_CA_CERTS` 和 `CURSOR_PRIVATE_INFERENCE_CONFIG` 环境变量启动 Cursor；不设置 `HTTPS_PROXY`。

回退 Cursor 用户设置：

```bash
./scripts/launch-cursor.sh --restore
```

可用 `APP_PATH`、`PROXY_PORT`、`CA_DIR`、`SETTINGS_FILE` 环境变量覆盖默认值。

## 验证

### 单元测试

```bash
bun test
```

覆盖 protobuf、CONNECT/TLS/HTTP2/HTTP1 mock、非 mock api2 转发、非 api2 直连隧道、上游 502、日志不泄露敏感头。

### 代理独立验证

```bash
# AdmitRun mock（HTTP/2）
curl -sS --proxy http://127.0.0.1:3427 \
  --cacert ~/.config/magpie/admitrun-mock/ca.crt --http2 \
  -X POST https://api2.cursor.sh/aiserver.v1.PrivateInferenceService/AdmitRun \
  -H 'Content-Type: application/proto' --data-binary '' | xxd

# 非 mock api2 路径转发
curl -sS --proxy http://127.0.0.1:3427 \
  --cacert ~/.config/magpie/admitrun-mock/ca.crt --http2 \
  https://api2.cursor.sh/ | head -c 120

# 非 api2 host 直连隧道（用系统 CA 验证真实证书）
curl -sS --proxy http://127.0.0.1:3427 --http2 https://api3.cursor.sh/ -o /dev/null -w '%{http_code}\n'
```

期望：AdmitRun 返回 200，body 前 38 字节为 `0a 24 <36 字节 UUID>`，后接 `prompt_model_metadata`（总长度大于 38）；`api2.cursor.sh/` 返回真实上游内容；`api3.cursor.sh` 通过直连隧道返回。

### Cursor 端到端

1. 确认 app 未被修改（与原始 3.36.4 安装包对比 `out/main.js` 哈希一致）。
2. 确认插件代码与配置中没有额外外部代理依赖。
3. `./scripts/launch-cursor.sh` 启动后，插件日志应出现：
   `[admitrun-mock] MITM POST /aiserver.v1.PrivateInferenceService/AdmitRun -> 200 (mock, usage_uuid=...)`
4. 在 Cursor 中使用本地 magpie 模型发送对话：不应出现 `permission_denied`，请求到达 magpie 网关 `127.0.0.1:3425` 并正常返回。
5. 打开账号/设置等触发控制面请求，插件日志应出现 `(proxy)` 转发记录；其他 host 出现 `CONNECT ... -> tunnel (direct)`。

### 单独调试

```bash
PROXY_PORT=3427 bun scripts/standalone.mjs
```

## 已知限制与风险

- TLS 拦截与本地 CA 信任具有侵入性；CA 私钥仅保存在 `~/.config/magpie/admitrun-mock`（chmod 600），卸载时需移除登录钥匙串信任；存在服务条款与合规风险。
- 非 `api2.cursor.sh` 流量由插件直连透传；若某些 Cursor host/功能需要外部代理才能访问，需要单独评估（不通过让插件依赖外部代理解决）。
- 若 Cursor 用户设置 `http.proxy` 未覆盖某些 extension host 请求，可能需要额外使用启动环境变量 fallback（会传入子进程，需验证影响）。
- `api2.cursor.sh` 的 HTTP/2 双向/流式 RPC、WebSocket 升级等需要完整转发；当前实现支持 HTTP/2 与 HTTP/1.1 普通请求转发。
- 证书/叶子证书到期需重新生成并重新安装信任；Cursor 升级后需重新核对 `PrivateInferenceService` host、TLS/ALPN 与 CA 信任行为。
- 新增本地监听端口 3427（以及内部临时 TLS 监听端口），均运行在现有 magpie-bun 插件宿主内，不启动新的代理进程。
