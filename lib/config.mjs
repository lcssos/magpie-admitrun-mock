import os from "node:os";
import path from "node:path";
import { DEFAULT_API_HOST, DEFAULT_CA_DIR } from "./ca.mjs";

export const DEFAULT_PROXY_PORT = 3427;
export { DEFAULT_API_HOST, DEFAULT_CA_DIR };

function parsePort(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new RangeError(`invalid ${name}: ${String(value)}`);
  }
  return n;
}

function resolveDir(value) {
  const raw = String(value || DEFAULT_CA_DIR);
  return path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir()));
}

export function resolveConfig(options = {}) {
  const proxyPort = parsePort(options.proxyPort, DEFAULT_PROXY_PORT, "proxyPort");
  const apiHost = String(options.apiHost ?? DEFAULT_API_HOST).trim().toLowerCase();
  if (!apiHost) throw new TypeError("apiHost must be non-empty");
  const caDir = resolveDir(options.caDir);
  const log = typeof options.log === "function"
    ? options.log
    : (line) => console.log(line);
  return { proxyPort, apiHost, caDir, log };
}
