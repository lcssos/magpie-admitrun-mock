import fs from "node:fs";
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
export const DEFAULT_MAGPIE_SETTINGS = path.join(
  os.homedir(),
  ".config",
  "magpie",
  "settings.json",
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

// 判断代理是否指回插件自身端口：避免插件自己的上游请求经代理回到自身形成循环。
function pointsToSelf(proxy, proxyPort) {
  try {
    const url = new URL(proxy);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return (host === "127.0.0.1" || host === "localhost" || host === "::1") && port === proxyPort;
  } catch {
    return false;
  }
}

// 读取 magpie 设置文件中的 proxy 字段；读取失败时按未配置上游处理。
function readMagpieProxySetting(settingsPath, log) {
  try {
    if (!fs.existsSync(settingsPath)) return "";
    const data = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return "";
    return typeof data.proxy === "string" ? data.proxy.trim() : "";
  } catch (error) {
    log(`[admitrun-mock] could not read magpie proxy setting ${settingsPath}: ${error?.message || error}`);
    return "";
  }
}

export function resolveConfig(options = {}) {
  const log = typeof options.log === "function"
    ? options.log
    : (line) => console.log(line);
  const proxyPort = parsePort(options.proxyPort, DEFAULT_PROXY_PORT, "proxyPort");
  const apiHost = String(options.apiHost ?? DEFAULT_API_HOST).trim().toLowerCase();
  if (!apiHost) throw new TypeError("apiHost must be non-empty");
  const caDir = resolvePath(options.caDir, DEFAULT_CA_DIR);
  const privateInferenceConfigPath = resolvePath(
    options.privateInferenceConfigPath,
    DEFAULT_PRIVATE_INFERENCE_CONFIG,
  );
  const magpieSettingsPath = resolvePath(
    options.magpieSettingsPath,
    DEFAULT_MAGPIE_SETTINGS,
  );
  const manageEnvironment = parseBool(options.manageEnvironment, true);
  const manageGitCommitExtension = parseBool(options.manageGitCommitExtension, true);

  // 上游代理解析：显式配置（或 direct/none/false）优先；未配置或为空字符串时
  // 沿用 magpie 设置里的 proxy，并忽略指回插件自身端口的值。
  const rawOption = options.upstreamProxy;
  const hasExplicitOption = !(
    rawOption === undefined ||
    rawOption === null ||
    (typeof rawOption === "string" && rawOption.trim() === "")
  );
  let upstreamProxy = "";
  let upstreamProxySource = "direct";
  if (hasExplicitOption) {
    upstreamProxy = normalizeUpstreamProxy(rawOption);
    upstreamProxySource = upstreamProxy ? "option" : "direct";
  } else {
    const fromMagpie = readMagpieProxySetting(magpieSettingsPath, log);
    if (fromMagpie) {
      try {
        const normalized = normalizeUpstreamProxy(fromMagpie);
        if (normalized && !pointsToSelf(normalized, proxyPort)) {
          upstreamProxy = normalized;
          upstreamProxySource = "magpie";
        } else if (normalized) {
          log(`[admitrun-mock] ignoring magpie proxy ${normalized}: it points back to plugin port ${proxyPort}`);
        }
      } catch (error) {
        log(`[admitrun-mock] ignoring invalid magpie proxy setting: ${error?.message || error}`);
      }
    }
  }

  return {
    proxyPort,
    apiHost,
    caDir,
    privateInferenceConfigPath,
    magpieSettingsPath,
    manageEnvironment,
    manageGitCommitExtension,
    upstreamProxy,
    upstreamProxySource,
    log,
  };
}
