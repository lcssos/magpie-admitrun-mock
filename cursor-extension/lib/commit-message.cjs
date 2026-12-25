"use strict";

const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
const DEFAULT_MODEL_FALLBACK = "auto/deepseek-v4.1-flash";
const MAX_DIFF_CHARS = 100000;
const REQUEST_TIMEOUT_MS = 60000;

function defaultPrivateInferenceConfigPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".config", "magpie", "private-inference.toml");
}

function resolvePrivateInferenceConfigPath({
  env = process.env,
  homeDir = os.homedir(),
  filePath,
} = {}) {
  if (filePath) return filePath;
  const fromEnv = typeof env.CURSOR_PRIVATE_INFERENCE_CONFIG === "string"
    ? env.CURSOR_PRIVATE_INFERENCE_CONFIG.trim()
    : "";
  return fromEnv || defaultPrivateInferenceConfigPath(homeDir);
}

// 从 private-inference.toml 的 [model_providers.*] 中读取 base_url；缺失/非法时回退默认网关。
function parsePrivateInferenceBaseUrl(text) {
  if (typeof text !== "string" || text.trim() === "") return DEFAULT_BASE_URL;
  let inProvider = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const name = section[1].trim();
      inProvider = name.startsWith("model_providers.") && name.slice("model_providers.".length).indexOf(".") === -1;
      continue;
    }
    if (!inProvider) continue;
    const match = /^base_url\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/.exec(line);
    if (!match) continue;
    const value = String(match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!/^https?:\/\//i.test(value)) return DEFAULT_BASE_URL;
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
    } catch {
      return DEFAULT_BASE_URL;
    }
  }
  return DEFAULT_BASE_URL;
}

function readCursorLocalApiKey(homeDir = os.homedir()) {
  try {
    const envPath = path.join(homeDir, ".config", "magpie", "cursor-local.env");
    const text = fs.readFileSync(envPath, "utf8");
    const match = /^\s*CURSOR_LOCAL_AGENT_API_KEY\s*=\s*(.*)$/m.exec(text);
    if (!match) return "";
    return match[1].trim().replace(/^["']|["']$/g, "");
  } catch {
    return "";
  }
}

function loadGatewayConfig({
  env = process.env,
  homeDir = os.homedir(),
  filePath,
} = {}) {
  const configPath = resolvePrivateInferenceConfigPath({ env, homeDir, filePath });
  let text = "";
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch {
    text = "";
  }
  const baseUrl = parsePrivateInferenceBaseUrl(text);
  const envKey = typeof env.CURSOR_LOCAL_AGENT_API_KEY === "string"
    ? env.CURSOR_LOCAL_AGENT_API_KEY.trim()
    : "";
  const apiKey = envKey || readCursorLocalApiKey(homeDir);
  return { baseUrl, apiKey, configPath };
}

function clipDiff(diff, maxDiffChars = MAX_DIFF_CHARS) {
  const text = String(diff ?? "");
  if (text.length <= maxDiffChars) return text;
  return `${text.slice(0, maxDiffChars)}\n... (diff truncated at ${maxDiffChars} characters; original ${text.length} characters)`;
}

function buildCommitPrompt(diff, recentMessages = [], { maxDiffChars = MAX_DIFF_CHARS } = {}) {
  const clipped = clipDiff(diff, maxDiffChars);
  const recent = (Array.isArray(recentMessages) ? recentMessages : [])
    .map((item) => String(item ?? "").trim())
    .filter(Boolean)
    .slice(0, 10);
  const styleHint = recent.length > 0
    ? `Recent commit messages (match their style and language):\n${recent.map((item) => `- ${item}`).join("\n")}\n\n`
    : "";
  return [
    {
      role: "system",
      content:
        "You write Git commit messages from a staged diff. Output only the commit message text. " +
        "Do not wrap it in code fences or quotes, and do not add explanations.",
    },
    {
      role: "user",
      content: `${styleHint}Staged diff:\n${clipped}`,
    },
  ];
}

function stripOuterQuotes(text) {
  let value = String(text ?? "").trim();
  const quotePairs = [['"', '"'], ["'", "'"], ["`", "`"], ["“", "”"]];
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of quotePairs) {
      if (value.length >= 2 && value.startsWith(open) && value.endsWith(close)) {
        const inner = value.slice(1, -1).trim();
        if (inner) {
          value = inner;
          changed = true;
        }
      }
    }
  }
  return value;
}

function sanitizeCommitMessage(text) {
  let value = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!value) return "";
  const fence = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(value);
  if (fence) value = fence[1];
  value = stripOuterQuotes(value.trim());
  return value.trim();
}

function requestJson(urlString, {
  method = "GET",
  headers = {},
  body,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch (error) {
      reject(new Error(`Invalid gateway URL: ${urlString}`));
      return;
    }
    const transport = url.protocol === "https:" ? https : http;
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      reject(new Error(`Unsupported gateway protocol: ${url.protocol}`));
      return;
    }
    const payload = body === undefined ? undefined : Buffer.from(String(body), "utf8");
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...headers,
          ...(payload ? { "content-length": String(payload.length) } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            statusCode: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        response.on("error", reject);
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`Gateway request timed out after ${timeoutMs}ms`));
    });
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

async function resolveModel({
  baseUrl = DEFAULT_BASE_URL,
  configuredModel = "",
  apiKey = "",
  requestJsonImpl = requestJson,
  fallbackModel = DEFAULT_MODEL_FALLBACK,
} = {}) {
  const selected = String(configuredModel ?? "").trim();
  if (selected) return selected;
  const normalizedBase = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  try {
    const headers = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const response = await requestJsonImpl(`${normalizedBase}/models`, { method: "GET", headers });
    if (response.statusCode >= 200 && response.statusCode < 300) {
      const data = JSON.parse(response.body);
      const first = Array.isArray(data?.data) ? data.data[0] : undefined;
      if (first && typeof first.id === "string" && first.id.trim()) return first.id.trim();
    }
  } catch {
    // Fall through to the known default model.
  }
  return fallbackModel;
}

async function generateCommitMessage({
  diff,
  recentMessages = [],
  baseUrl = DEFAULT_BASE_URL,
  model,
  configuredModel,
  apiKey = "",
  maxTokens = 300,
  temperature = 0.2,
  requestJsonImpl = requestJson,
} = {}) {
  if (!String(diff ?? "").trim()) {
    throw new Error("No staged diff to generate a commit message from.");
  }
  const normalizedBase = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const selectedModel = await resolveModel({
    baseUrl: normalizedBase,
    configuredModel: configuredModel ?? model ?? "",
    apiKey,
    requestJsonImpl,
  });
  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const body = JSON.stringify({
    model: selectedModel,
    messages: buildCommitPrompt(diff, recentMessages),
    stream: false,
    temperature,
    max_tokens: maxTokens,
  });
  const response = await requestJsonImpl(`${normalizedBase}/chat/completions`, {
    method: "POST",
    headers,
    body,
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    const snippet = String(response.body ?? "").slice(0, 300).replace(/\s+/g, " ");
    throw new Error(`magpie gateway HTTP ${response.statusCode}${snippet ? `: ${snippet}` : ""}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw new Error("magpie gateway returned invalid JSON");
  }
  const content = parsed?.choices?.[0]?.message?.content;
  const message = sanitizeCommitMessage(typeof content === "string" ? content : "");
  if (!message) throw new Error("magpie gateway returned an empty commit message");
  return message;
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL_FALLBACK,
  MAX_DIFF_CHARS,
  buildCommitPrompt,
  clipDiff,
  defaultPrivateInferenceConfigPath,
  generateCommitMessage,
  loadGatewayConfig,
  parsePrivateInferenceBaseUrl,
  readCursorLocalApiKey,
  requestJson,
  resolveModel,
  resolvePrivateInferenceConfigPath,
  sanitizeCommitMessage,
};
