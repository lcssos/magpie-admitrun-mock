import { resolveConfig } from "../lib/config.mjs";
import { startMitmProxy } from "../lib/mitm-proxy.mjs";

const options = {};
if (process.env.PROXY_PORT !== undefined) options.proxyPort = process.env.PROXY_PORT;
if (process.env.API_HOST !== undefined) options.apiHost = process.env.API_HOST;
if (process.env.CA_DIR !== undefined) options.caDir = process.env.CA_DIR;

const config = resolveConfig(options);
const mitm = await startMitmProxy({
  proxyPort: config.proxyPort,
  apiHost: config.apiHost,
  caDir: config.caDir,
  log: config.log,
});

const shutdown = () => {
  mitm.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
