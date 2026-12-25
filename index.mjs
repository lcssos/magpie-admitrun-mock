// Magpie plugin entry: starts the local MITM proxy (3427) in magpie's existing
// Bun plugin host. The proxy intercepts api2.cursor.sh for AdmitRun/ReportUsage
// and forwards other requests directly, without any external proxy dependency.
import fs from "node:fs";
import path from "node:path";
import { resolveConfig } from "./lib/config.mjs";
import { ensureIntegration } from "./lib/integration.mjs";
import { startMitmProxy } from "./lib/mitm-proxy.mjs";

let started = null;

async function start(options) {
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
  return { mitm, integration };
}

export default {
  id: "admitrun-mock",
  server: async (_input, options) => {
    if (!started) {
      started = start(options).catch((error) => {
        started = null;
        throw error;
      });
    }
    await started;
    return {};
  },
};
