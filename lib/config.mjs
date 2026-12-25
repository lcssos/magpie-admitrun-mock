import os from "node:os";
import path from "node:path";
import { DEFAULT_API_HOST, DEFAULT_CA_DIR } from "./ca.mjs";

export const DEFAULT_PROXY_PORT = 3427;
export const DEFAULT_PRIVATE_INFERENCE_CONFIG = path.join(
  os.homedir(),
  ".config",
  "magpie",
  "private-inference.toml",
);
export { DEFAULT_API_HOST, DEFAULT_CA_DIR };

function parsePort(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new RangeError(`invalid ${name}: ${String(value)}`);
  }
  return n;
}

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  throw new TypeError(`invalid boolean: ${String(value)}`);
}

function resolvePath(value, fallback) {
  const raw = String(value || fallback);
  return path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir()));
}

function normalizeUpstreamProxy(value) {
  if (value === undefined || value === null) return "";
  if (value === false) return "";
  const text = String(value).trim();
  if (text === "" || text.toLowerCase() === "direct" || text.toLowerCase() === "none") {
    return "";
  }
  let raw = text;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = `http://${raw}`;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("upstreamProxy must be an http or https proxy URL");
  }
  return url.href.replace(/\/+$/, "");
}

export function resolveConfig(options = {}) {
  const proxyPort = parsePort(options.proxyPort, DEFAULT_PROXY_PORT, "proxyPort");
  const apiHost = String(options.apiHost ?? DEFAULT_API_HOST).trim().toLowerCase();
  if (!apiHost) throw new TypeError("apiHost must be non-empty");
  const caDir = resolvePath(options.caDir, DEFAULT_CA_DIR);
  const privateInferenceConfigPath = resolvePath(
    options.privateInferenceConfigPath,
    DEFAULT_PRIVATE_INFERENCE_CONFIG,
  );
  const manageEnvironment = parseBool(options.manageEnvironment, true);
  const upstreamProxy = normalizeUpstreamProxy(options.upstreamProxy);
  const log = typeof options.log === "function"
    ? options.log
    : (line) => console.log(line);
  return {
    proxyPort,
    apiHost,
    caDir,
    privateInferenceConfigPath,
    manageEnvironment,
    upstreamProxy,
    log,
  };
}
