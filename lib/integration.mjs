import { execFileSync as defaultExecFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCH_AGENT_LABEL = "com.magpie.admitrun-mock.env";
export const LEGACY_NO_PROXY = "localhost,127.0.0.1,::1,*.local";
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

  const cleaned = cleanLegacyCursorSettings({
    filePath: cursorSettingsPath(homeDir),
    proxyPort,
    log,
  });
  status.settingsChanged = cleaned.changed;
  status.settingsRemoved = cleaned.removed;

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
  const cleaned = cleanLegacyCursorSettings({ filePath: cursorSettingsPath(homeDir), log });
  return { envUnset: true, settingsChanged: cleaned.changed };
}
