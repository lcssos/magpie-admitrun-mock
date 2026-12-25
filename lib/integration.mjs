import { execFileSync as defaultExecFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCH_AGENT_LABEL = "com.magpie.admitrun-mock.env";
export const LEGACY_NO_PROXY = "localhost,127.0.0.1,::1,*.local";
export const CURSOR_PROXY_KEYS = ["http.proxy", "https.proxy"];
export const CURSOR_BACKUP_SUFFIX = ".magpie-admitrun-mock.bak";
export const ENV_KEYS = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "CURSOR_PRIVATE_INFERENCE_CONFIG",
  "CURSOR_LOCAL_AGENT_API_KEY",
];

export const DEFAULT_PRIVATE_INFERENCE_TOML = `# Cursor Private Inference config pointing at the local magpie gateway.
[models]
auto_review_with_turn_model = true

[features]
web_fetch = true

[model_providers.magpie]
base_url = "http://127.0.0.1:3425/v1"
env_key = ["CURSOR_LOCAL_AGENT_API_KEY", "ANTHROPIC_AUTH_TOKEN"]
api_backend = "chat_completions"
show_listed_models = true
`;

export function cursorSettingsPath(homeDir = os.homedir()) {
  return path.join(
    homeDir,
    "Library",
    "Application Support",
    "Cursor Private Inference",
    "User",
    "settings.json",
  );
}

export function envScriptPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".config", "magpie", "admitrun-mock", "set-cursor-env.sh");
}

export function launchAgentPlistPath(homeDir = os.homedir()) {
  return path.join(homeDir, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

function defaultLogPath(homeDir) {
  return path.join(homeDir, "Library", "Logs", "magpie", "admitrun-mock-env.log");
}

export function cleanLegacyCursorSettings({
  filePath = cursorSettingsPath(),
  proxyPort = 3427,
  noProxy = LEGACY_NO_PROXY,
  log = () => {},
} = {}) {
  const result = { path: filePath, changed: false, removed: [] };
  if (!fs.existsSync(filePath)) return result;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (data === null || typeof data !== "object" || Array.isArray(data)) return result;
  } catch (error) {
    log(`[admitrun-mock] could not parse Cursor settings ${filePath}: ${error?.message || error}`);
    return result;
  }

  const legacyProxy = `http://127.0.0.1:${proxyPort}`;
  if (data["http.proxy"] === legacyProxy) {
    delete data["http.proxy"];
    result.removed.push("http.proxy");
  }
  const noProxyArray = noProxy.split(",").map((v) => v.trim());
  const currentNoProxy = data["http.noProxy"];
  const isLegacyNoProxy = currentNoProxy === noProxy ||
    (Array.isArray(currentNoProxy) &&
      currentNoProxy.length === noProxyArray.length &&
      currentNoProxy.every((v, i) => v === noProxyArray[i]));
  if (isLegacyNoProxy) {
    delete data["http.noProxy"];
    result.removed.push("http.noProxy");
  }
  if (result.removed.length === 0) return result;

  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 4) + "\n", "utf8");
    result.changed = true;
  } catch (error) {
    log(`[admitrun-mock] could not update Cursor settings ${filePath}: ${error?.message || error}`);
  }
  return result;
}

export function cursorProxyOwnershipPath(homeDir = os.homedir(), caDir) {
  return path.join(
    caDir ?? path.join(homeDir, ".config", "magpie", "admitrun-mock"),
    "cursor-proxy-ownership.json",
  );
}

function readCursorProxyOwnership(filePath, log = () => {}) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data;
  } catch (error) {
    log(`[admitrun-mock] could not read cursor proxy ownership ${filePath}: ${error?.message || error}`);
    return null;
  }
}

function previousSummary(previous = {}) {
  const out = {};
  for (const key of CURSOR_PROXY_KEYS) {
    const entry = previous[key];
    out[key] = entry?.present ? entry.value : null;
  }
  return out;
}

function removeLegacyNoProxy(data, log = () => {}) {
  const noProxyArray = LEGACY_NO_PROXY.split(",").map((v) => v.trim());
  const currentNoProxy = data["http.noProxy"];
  const isLegacy = currentNoProxy === LEGACY_NO_PROXY ||
    (Array.isArray(currentNoProxy) &&
      currentNoProxy.length === noProxyArray.length &&
      currentNoProxy.every((v, i) => v === noProxyArray[i]));
  if (isLegacy) {
    delete data["http.noProxy"];
    return true;
  }
  return false;
}

function writeSettingsJson(filePath, data, mode) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 4) + "\n", "utf8");
  if (mode) {
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // Best effort.
    }
  }
}

// 插件占有 Cursor Private Inference 的 http.proxy / https.proxy：
// 首次接管前备份 settings.json 并记录原值；重复调用幂等，不覆盖已记录的原值。
export function syncCursorProxySettings({
  filePath = cursorSettingsPath(),
  ownershipPath = cursorProxyOwnershipPath(),
  proxyPort = 3427,
  log = () => {},
} = {}) {
  const ownedValue = `http://127.0.0.1:${proxyPort}`;
  const result = {
    path: filePath,
    changed: false,
    removed: [],
    backupPath: null,
    previous: {},
    ownedValue,
    active: false,
  };
  if (!fs.existsSync(filePath)) return result;
  let data;
  let mode;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    data = JSON.parse(raw);
    if (data === null || typeof data !== "object" || Array.isArray(data)) return result;
    mode = fs.statSync(filePath).mode & 0o777;
  } catch (error) {
    log(`[admitrun-mock] could not parse Cursor settings ${filePath}: ${error?.message || error}`);
    return result;
  }

  let ownership = readCursorProxyOwnership(ownershipPath, log);
  if (!ownership || ownership.settingsPath !== filePath) ownership = null;
  if (!ownership) {
    // 首次接管：保留原值并备份整份设置文件，之后只追加更新元信息。
    const previous = {};
    for (const key of CURSOR_PROXY_KEYS) {
      previous[key] = Object.prototype.hasOwnProperty.call(data, key)
        ? { present: true, value: data[key] }
        : { present: false };
    }
    const backupPath = `${filePath}${CURSOR_BACKUP_SUFFIX}`;
    try {
      if (!fs.existsSync(backupPath)) {
        fs.copyFileSync(filePath, backupPath);
        fs.chmodSync(backupPath, mode);
      }
    } catch (error) {
      log(`[admitrun-mock] could not back up Cursor settings to ${backupPath}: ${error?.message || error}`);
    }
    ownership = {
      settingsPath: filePath,
      backupPath,
      ownedValue,
      previous,
      createdAt: new Date().toISOString(),
    };
  } else if (ownership.backupPath && !fs.existsSync(ownership.backupPath)) {
    try {
      fs.copyFileSync(filePath, ownership.backupPath);
      if (mode) fs.chmodSync(ownership.backupPath, mode);
    } catch (error) {
      log(`[admitrun-mock] could not restore Cursor settings backup ${ownership.backupPath}: ${error?.message || error}`);
    }
  }

  result.backupPath = ownership.backupPath ?? null;
  result.previous = previousSummary(ownership.previous);
  result.active = true;
  let changed = false;
  let removedLegacy = false;

  // 兼容清理旧版本插件写过的 http.noProxy；用户自定义值保留。
  if (removeLegacyNoProxy(data)) {
    changed = true;
    removedLegacy = true;
    result.removed.push("http.noProxy");
  }
  // 插件持续占有这两个键；用户改回其他值时再次占回，但原值只在首次接管时记录。
  for (const key of CURSOR_PROXY_KEYS) {
    if (data[key] !== ownedValue) {
      data[key] = ownedValue;
      changed = true;
    }
  }

  ownership.ownedValue = ownedValue;
  ownership.updatedAt = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(ownershipPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(ownershipPath, JSON.stringify(ownership, null, 2) + "\n", { mode: 0o600 });
  } catch (error) {
    log(`[admitrun-mock] could not write cursor proxy ownership ${ownershipPath}: ${error?.message || error}`);
  }
  if (changed || removedLegacy) {
    try {
      writeSettingsJson(filePath, data, mode);
      result.changed = true;
    } catch (error) {
      log(`[admitrun-mock] could not update Cursor settings ${filePath}: ${error?.message || error}`);
    }
  }
  return result;
}

// 停用/卸载时恢复插件接管的代理键：仅当当前值仍是插件写入值时才恢复原值
// （原本不存在的键删除；用户已手动改成其他值时保留并记录跳过）。
export function restoreCursorProxySettings({
  filePath = cursorSettingsPath(),
  ownershipPath = cursorProxyOwnershipPath(),
  log = () => {},
} = {}) {
  const result = { path: filePath, changed: false, restored: [], skipped: [], removed: [], backupPath: null };
  if (!fs.existsSync(filePath)) return result;
  let data;
  let mode;
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (data === null || typeof data !== "object" || Array.isArray(data)) return result;
    mode = fs.statSync(filePath).mode & 0o777;
  } catch (error) {
    log(`[admitrun-mock] could not parse Cursor settings ${filePath}: ${error?.message || error}`);
    return result;
  }
  const ownership = readCursorProxyOwnership(ownershipPath, log);
  if (!ownership || ownership.settingsPath !== filePath) {
    // 没有所有权记录时回退到旧版清理（只移除等于旧 3427 代理的键）。
    const cleaned = cleanLegacyCursorSettings({ filePath, log });
    result.changed = cleaned.changed;
    result.removed = cleaned.removed;
    return result;
  }
  result.backupPath = ownership.backupPath ?? null;
  const ownedValue = ownership.ownedValue ?? "http://127.0.0.1:3427";
  const previous = ownership.previous ?? {};
  let changed = false;

  for (const key of CURSOR_PROXY_KEYS) {
    if (data[key] !== ownedValue) {
      // 当前值不是插件写的（缺失或用户改成别的值），不覆盖用户设置。
      result.skipped.push(key);
      continue;
    }
    const entry = previous[key];
    if (entry?.present) {
      if (data[key] !== entry.value) {
        data[key] = entry.value;
        changed = true;
      }
    } else {
      delete data[key];
      changed = true;
    }
    result.restored.push(key);
  }
  // 旧版 http.noProxy 清理在恢复流程中继续保留。
  if (removeLegacyNoProxy(data)) {
    changed = true;
    result.removed.push("http.noProxy");
  }

  if (changed) {
    try {
      writeSettingsJson(filePath, data, mode);
      result.changed = true;
    } catch (error) {
      log(`[admitrun-mock] could not restore Cursor settings ${filePath}: ${error?.message || error}`);
    }
  }
  if (result.skipped.length > 0) {
    log(`[admitrun-mock] kept user-modified Cursor proxy settings: ${result.skipped.join(", ")}`);
  } else {
    try {
      fs.rmSync(ownershipPath, { force: true });
    } catch {
      // ignore
    }
  }
  return result;
}

export function ensurePrivateInferenceConfig({
  filePath = path.join(os.homedir(), ".config", "magpie", "private-inference.toml"),
  log = () => {},
} = {}) {
  const result = { path: filePath, created: false };
  if (fs.existsSync(filePath)) return result;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, DEFAULT_PRIVATE_INFERENCE_TOML, { mode: 0o600 });
    result.created = true;
  } catch (error) {
    log(`[admitrun-mock] could not create ${filePath}: ${error?.message || error}`);
  }
  return result;
}

export function certificateTrusted({ leafCertPath, exec = defaultExecFileSync } = {}) {
  if (!leafCertPath) return false;
  try {
    exec("security", ["verify-cert", "-c", leafCertPath, "-p", "ssl"], {
      timeout: 5000,
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

export function buildEnvScript({
  proxyPort = 3427,
  caCertPath,
  privateInferenceConfigPath,
} = {}) {
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  return [
    "#!/bin/sh",
    "# Managed by magpie-admitrun-mock. Sets per-user launchd environment for Cursor.",
    "set -eu",
    'ENV_FILE="$HOME/.config/magpie/cursor-local.env"',
    'KEY="${CURSOR_LOCAL_AGENT_API_KEY:-}"',
    'if [ -r "$ENV_FILE" ]; then',
    "  LINE=\"$(sed -n 's/^CURSOR_LOCAL_AGENT_API_KEY=//p' \"$ENV_FILE\" | head -n 1)\"",
    '  if [ -n "$LINE" ]; then KEY="$LINE"; fi',
    "fi",
    `/bin/launchctl setenv HTTPS_PROXY ${shQuote(proxyUrl)}`,
    `/bin/launchctl setenv HTTP_PROXY ${shQuote(proxyUrl)}`,
    `/bin/launchctl setenv NO_PROXY ${shQuote(LEGACY_NO_PROXY)}`,
    `/bin/launchctl setenv NODE_EXTRA_CA_CERTS ${shQuote(caCertPath)}`,
    `/bin/launchctl setenv CURSOR_PRIVATE_INFERENCE_CONFIG ${shQuote(privateInferenceConfigPath)}`,
    'if [ -n "$KEY" ]; then /bin/launchctl setenv CURSOR_LOCAL_AGENT_API_KEY "$KEY"; fi',
    "",
  ].join("\n");
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildLaunchAgentPlist({
  label = LAUNCH_AGENT_LABEL,
  scriptPath,
  logPath = "/dev/null",
} = {}) {
  const args = ["/bin/sh", scriptPath].map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    args,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>LimitLoadToSessionType</key>",
    "  <string>Aqua</string>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function writeIfChanged(filePath, content, mode) {
  let changed = true;
  try {
    changed = fs.readFileSync(filePath, "utf8") !== content;
  } catch {
    changed = true;
  }
  if (changed) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, content, { mode });
  }
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Best effort.
  }
  return changed;
}

function runLaunchctl(exec, args, log) {
  try {
    exec("launchctl", args, { timeout: 5000, stdio: "pipe", encoding: "utf8" });
    return true;
  } catch (error) {
    const detail = error?.stderr?.toString?.().trim() || error?.message || String(error);
    log(`[admitrun-mock] launchctl ${args[0]} failed: ${detail}`);
    return false;
  }
}

export function ensureIntegration({
  config,
  homeDir = os.homedir(),
  platform = process.platform,
  uid = typeof process.getuid === "function" ? process.getuid() : undefined,
  exec = defaultExecFileSync,
  log = config?.log ?? (() => {}),
  certs,
} = {}) {
  const proxyPort = config?.proxyPort ?? 3427;
  const privateInferenceConfigPath = config?.privateInferenceConfigPath ??
    path.join(homeDir, ".config", "magpie", "private-inference.toml");
  const manageEnvironment = config?.manageEnvironment !== false;
  const status = {
    caTrusted: false,
    settingsChanged: false,
    settingsRemoved: [],
    settingsBackupPath: null,
    cursorProxy: { active: false, url: `http://127.0.0.1:${proxyPort}`, backupPath: null, previous: {} },
    privateConfigCreated: false,
    envScriptPath: null,
    launchAgentPath: null,
    launchAgentLoaded: false,
    envApplied: false,
  };

  if (platform === "darwin") {
    status.caTrusted = certificateTrusted({ leafCertPath: certs?.leafCertPath, exec });
    if (!status.caTrusted && certs?.leafCertPath && certs?.caCertPath) {
      try {
        exec("security", [
          "add-trusted-cert", "-r", "trustRoot",
          "-k", path.join(homeDir, "Library", "Keychains", "login.keychain-db"),
          certs.caCertPath,
        ], { timeout: 15000, stdio: "pipe" });
        status.caTrusted = certificateTrusted({ leafCertPath: certs.leafCertPath, exec });
      } catch (error) {
        const detail = error?.stderr?.toString?.().trim() || error?.message || String(error);
        log(`[admitrun-mock] could not trust plugin CA in login keychain: ${detail}`);
      }
    }
  }

  const synced = syncCursorProxySettings({
    filePath: cursorSettingsPath(homeDir),
    ownershipPath: cursorProxyOwnershipPath(homeDir, config?.caDir),
    proxyPort,
    log,
  });
  status.settingsChanged = synced.changed;
  status.settingsRemoved = synced.removed;
  status.settingsBackupPath = synced.backupPath;
  status.cursorProxy = {
    active: synced.active,
    url: synced.ownedValue,
    backupPath: synced.backupPath,
    previous: synced.previous,
  };

  const privateConfig = ensurePrivateInferenceConfig({
    filePath: privateInferenceConfigPath,
    log,
  });
  status.privateConfigCreated = privateConfig.created;

  if (platform === "darwin" && manageEnvironment) {
    const scriptPath = envScriptPath(homeDir);
    const script = buildEnvScript({
      proxyPort,
      caCertPath: certs?.caCertPath ?? path.join(homeDir, ".config", "magpie", "admitrun-mock", "ca.crt"),
      privateInferenceConfigPath,
    });
    try {
      writeIfChanged(scriptPath, script, 0o700);
      status.envScriptPath = scriptPath;
    } catch (error) {
      log(`[admitrun-mock] could not write env script ${scriptPath}: ${error?.message || error}`);
    }

    const logPath = defaultLogPath(homeDir);
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    } catch {
      // Best effort.
    }
    const plistPath = launchAgentPlistPath(homeDir);
    const plist = buildLaunchAgentPlist({ scriptPath, logPath });
    try {
      writeIfChanged(plistPath, plist, 0o644);
      status.launchAgentPath = plistPath;
    } catch (error) {
      log(`[admitrun-mock] could not write LaunchAgent ${plistPath}: ${error?.message || error}`);
    }

    if (status.envScriptPath) {
      try {
        exec("/bin/sh", [status.envScriptPath], { timeout: 5000, stdio: "pipe" });
        status.envApplied = true;
      } catch (error) {
        const detail = error?.stderr?.toString?.().trim() || error?.message || String(error);
        log(`[admitrun-mock] could not apply launchctl environment: ${detail}`);
      }
    }

    if (status.launchAgentPath && uid !== undefined) {
      const domain = `gui/${uid}`;
      const service = `${domain}/${LAUNCH_AGENT_LABEL}`;
      let loaded = false;
      try {
        exec("launchctl", ["print", service], { timeout: 5000, stdio: "pipe" });
        loaded = true;
      } catch {
        loaded = false;
      }
      if (loaded) {
        runLaunchctl(exec, ["bootout", service], log);
      }
      if (runLaunchctl(exec, ["bootstrap", domain, status.launchAgentPath], log)) {
        runLaunchctl(exec, ["enable", service], log);
        status.launchAgentLoaded = true;
      }
    }
  } else if (!manageEnvironment) {
    log("[admitrun-mock] manageEnvironment is false; skipped persistent environment setup");
  }

  return status;
}

export function removeIntegration({
  homeDir = os.homedir(),
  platform = process.platform,
  uid = typeof process.getuid === "function" ? process.getuid() : undefined,
  exec = defaultExecFileSync,
  log = () => {},
  caDir,
} = {}) {
  if (platform === "darwin" && uid !== undefined) {
    const service = `gui/${uid}/${LAUNCH_AGENT_LABEL}`;
    try {
      exec("launchctl", ["bootout", service], { timeout: 5000, stdio: "pipe" });
    } catch {
      // Not loaded.
    }
    for (const key of ENV_KEYS) {
      try {
        exec("launchctl", ["unsetenv", key], { timeout: 5000, stdio: "pipe" });
      } catch {
        // Ignore.
      }
    }
  }
  try {
    fs.rmSync(launchAgentPlistPath(homeDir), { force: true });
  } catch {
    // Ignore.
  }
  try {
    fs.rmSync(envScriptPath(homeDir), { force: true });
  } catch {
    // Ignore.
  }
  const restored = restoreCursorProxySettings({
    filePath: cursorSettingsPath(homeDir),
    ownershipPath: cursorProxyOwnershipPath(homeDir, caDir),
    log,
  });
  return {
    envUnset: true,
    settingsChanged: restored.changed,
    settingsRestored: restored.restored,
    settingsSkipped: restored.skipped,
  };
}
