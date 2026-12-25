// Magpie plugin entry: starts the local MITM proxy (3427) in magpie's existing
// Bun plugin host. The proxy intercepts api2.cursor.sh for AdmitRun/ReportUsage
// and forwards other requests directly, without any external proxy dependency.
import fs from "node:fs";
import path from "node:path";
import { resolveConfig } from "./lib/config.mjs";
import { ensureIntegration } from "./lib/integration.mjs";
import { startMitmProxy } from "./lib/mitm-proxy.mjs";

async function launch(options) {
  const config = resolveConfig(options);
  const mitm = await startMitmProxy({
    proxyPort: config.proxyPort,
    apiHost: config.apiHost,
    caDir: config.caDir,
    upstreamProxy: config.upstreamProxy,
    log: config.log,
  });

  let integration;
  try {
    integration = ensureIntegration({
      config,
      log: config.log,
      certs: mitm.certs,
    });
  } catch (error) {
    config.log(`[admitrun-mock] integration setup failed: ${error?.message || error}`);
    integration = { error: String(error?.message || error) };
  }

  try {
    fs.mkdirSync(config.caDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(config.caDir, "state.json"),
      JSON.stringify({
        proxyPort: mitm.port,
        apiHost: config.apiHost,
        pid: process.pid,
        updatedAt: new Date().toISOString(),
        integration,
      }, null, 2) + "\n",
      { mode: 0o600 },
    );
  } catch (error) {
    config.log(`[admitrun-mock] could not write state.json: ${error?.message || error}`);
  }
  return { mitm, integration, options };
}

// 记录当前实例：同一宿主内再次触发 server 钩子且配置变化时先停旧实例再启动新实例，
// 避免固定端口 3427 冲突；启动失败时尝试恢复旧配置实例。
let current = null;

function optionsKey(options) {
  return JSON.stringify(options ?? {}, (key, value) => (typeof value === "function" ? undefined : value));
}

function stopInstance(entry) {
  if (!entry) return;
  try {
    entry.mitm?.stop();
  } catch {
    // ignore
  }
}

export default {
  id: "admitrun-mock",
  server: async (_input, options = {}) => {
    const key = optionsKey(options);
    if (current && current.key === key) {
      await current.promise;
      return {};
    }

    const previous = current;
    if (previous) {
      // 先停止旧监听释放 3427，再按新 options 启动。
      current = null;
      stopInstance(previous);
    }

    const entry = { key, options, promise: null, mitm: null };
    entry.promise = launch(options).then(
      (result) => {
        entry.mitm = result.mitm;
        return result;
      },
      (error) => {
        if (current === entry) current = null;
        throw error;
      },
    );
    current = entry;
    try {
      await entry.promise;
    } catch (error) {
      // 新配置启动失败时，尽量按旧配置恢复原实例。
      if (previous) {
        try {
          const restored = await launch(previous.options);
          current = { key: previous.key, options: previous.options, promise: Promise.resolve(restored), mitm: restored.mitm };
        } catch {
          // 恢复失败时保持错误抛出。
        }
      }
      throw error;
    }
    return {};
  },
};
