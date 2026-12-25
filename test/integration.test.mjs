import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveConfig } from "../lib/config.mjs";
import {
  buildEnvScript,
  buildLaunchAgentPlist,
  certificateTrusted,
  cleanLegacyCursorSettings,
  CURSOR_BACKUP_SUFFIX,
  cursorProxyOwnershipPath,
  cursorSettingsPath,
  DEFAULT_PRIVATE_INFERENCE_TOML,
  ensureIntegration,
  ensurePrivateInferenceConfig,
  envScriptPath,
  LAUNCH_AGENT_LABEL,
  launchAgentPlistPath,
  LEGACY_NO_PROXY,
  removeIntegration,
  restoreCursorProxySettings,
  syncCursorProxySettings,
} from "../lib/integration.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-integration-test-"));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

describe("config options", () => {
  test("parses manageEnvironment and explicit upstreamProxy", () => {
    const c = resolveConfig({
      proxyPort: 4000,
      manageEnvironment: "false",
      upstreamProxy: "127.0.0.1:8888",
      magpieSettingsPath: path.join(tmpRoot, "unused-magpie-settings.json"),
      log: () => {},
    });
    expect(c.proxyPort).toBe(4000);
    expect(c.manageEnvironment).toBe(false);
    expect(c.upstreamProxy).toBe("http://127.0.0.1:8888");
    expect(c.upstreamProxySource).toBe("option");
  });

  test("upstreamProxy defaults to direct when no magpie proxy exists", () => {
    const c = resolveConfig({
      magpieSettingsPath: path.join(tmpRoot, "missing-magpie-settings.json"),
      log: () => {},
    });
    expect(c.upstreamProxy).toBe("");
    expect(c.upstreamProxySource).toBe("direct");
    expect(c.manageEnvironment).toBe(true);
  });

  test("inherits magpie proxy setting when upstreamProxy is unset", () => {
    const settings = path.join(tmpRoot, "magpie-settings.json");
    fs.writeFileSync(settings, JSON.stringify({ proxy: "http://127.0.0.1:9567/" }));
    const c = resolveConfig({ magpieSettingsPath: settings, log: () => {} });
    expect(c.upstreamProxy).toBe("http://127.0.0.1:9567");
    expect(c.upstreamProxySource).toBe("magpie");
  });

  test("explicit direct disables magpie proxy inheritance", () => {
    const settings = path.join(tmpRoot, "magpie-settings-direct.json");
    fs.writeFileSync(settings, JSON.stringify({ proxy: "http://127.0.0.1:9567" }));
    const c = resolveConfig({ upstreamProxy: "direct", magpieSettingsPath: settings, log: () => {} });
    expect(c.upstreamProxy).toBe("");
    expect(c.upstreamProxySource).toBe("direct");
  });

  test("ignores a magpie proxy pointing back to the plugin port", () => {
    const settings = path.join(tmpRoot, "magpie-settings-self.json");
    fs.writeFileSync(settings, JSON.stringify({ proxy: "http://127.0.0.1:3427/" }));
    const logs = [];
    const c = resolveConfig({
      proxyPort: 3427,
      magpieSettingsPath: settings,
      log: (line) => logs.push(line),
    });
    expect(c.upstreamProxy).toBe("");
    expect(logs.join("\n")).toContain("points back to plugin port 3427");
  });
});

describe("legacy Cursor http.proxy cleanup", () => {
  test("removes only plugin-written proxy values and keeps other settings", () => {
    const home = path.join(tmpRoot, "cleanup-removes");
    const file = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      "window.autoDetectColorScheme": true,
      "update.mode": "none",
      "http.proxy": "http://127.0.0.1:3427",
      "http.noProxy": LEGACY_NO_PROXY,
      "editor.fontSize": 14,
    }));
    const result = cleanLegacyCursorSettings({ filePath: file, proxyPort: 3427 });
    expect(result.changed).toBe(true);
    expect(result.removed.sort()).toEqual(["http.noProxy", "http.proxy"]);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data["http.proxy"]).toBeUndefined();
    expect(data["http.noProxy"]).toBeUndefined();
    expect(data["window.autoDetectColorScheme"]).toBe(true);
    expect(data["update.mode"]).toBe("none");
    expect(data["editor.fontSize"]).toBe(14);
  });

  test("keeps a different user http.proxy and noProxy", () => {
    const home = path.join(tmpRoot, "cleanup-keeps");
    const file = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      "http.proxy": "http://127.0.0.1:7890",
      "http.noProxy": "corp.example.com",
    }));
    const result = cleanLegacyCursorSettings({ filePath: file, proxyPort: 3427 });
    expect(result.changed).toBe(false);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data["http.proxy"]).toBe("http://127.0.0.1:7890");
    expect(data["http.noProxy"]).toBe("corp.example.com");
  });

  test("handles missing settings file", () => {
    const result = cleanLegacyCursorSettings({ filePath: path.join(tmpRoot, "missing.json") });
    expect(result.changed).toBe(false);
    expect(result.removed).toEqual([]);
  });
});

describe("Cursor proxy ownership", () => {
  test("owns http.proxy and https.proxy, backs up settings, and records previous values", () => {
    const home = path.join(tmpRoot, "own-first");
    const file = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      "http.proxy": "http://127.0.0.1:9567",
      "https.proxy": "http://127.0.0.1:9567",
      "theme": "dark",
      "update.mode": "default",
    }));
    const ownershipPath = cursorProxyOwnershipPath(home);
    const result = syncCursorProxySettings({ filePath: file, ownershipPath, proxyPort: 3427 });
    expect(result.active).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.previous).toEqual({
      "http.proxy": "http://127.0.0.1:9567",
      "https.proxy": "http://127.0.0.1:9567",
    });
    expect(result.backupPath).toBe(`${file}${CURSOR_BACKUP_SUFFIX}`);
    expect(fs.existsSync(result.backupPath)).toBe(true);
    const backup = JSON.parse(fs.readFileSync(result.backupPath, "utf8"));
    expect(backup["http.proxy"]).toBe("http://127.0.0.1:9567");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data["http.proxy"]).toBe("http://127.0.0.1:3427");
    expect(data["https.proxy"]).toBe("http://127.0.0.1:3427");
    expect(data.theme).toBe("dark");
    expect(data["update.mode"]).toBe("default");
    expect(fs.existsSync(ownershipPath)).toBe(true);
  });

  test("is idempotent and keeps the first-recorded previous values after user edits", () => {
    const home = path.join(tmpRoot, "own-idempotent");
    const file = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      "http.proxy": "http://127.0.0.1:9567",
      "https.proxy": "http://127.0.0.1:9567",
      "theme": "dark",
    }));
    const ownershipPath = cursorProxyOwnershipPath(home);
    const first = syncCursorProxySettings({ filePath: file, ownershipPath, proxyPort: 3427 });
    expect(first.changed).toBe(true);
    const second = syncCursorProxySettings({ filePath: file, ownershipPath, proxyPort: 3427 });
    expect(second.changed).toBe(false);
    expect(second.previous).toEqual(first.previous);

    // 用户中途手动改为其他代理：插件仍占回自己的值，但保留最初记录的原值。
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data["http.proxy"] = "http://127.0.0.1:7890";
    fs.writeFileSync(file, JSON.stringify(data));
    const third = syncCursorProxySettings({ filePath: file, ownershipPath, proxyPort: 3427 });
    expect(third.changed).toBe(true);
    expect(third.previous).toEqual(first.previous);
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(after["http.proxy"]).toBe("http://127.0.0.1:3427");
    expect(after["https.proxy"]).toBe("http://127.0.0.1:3427");
  });

  test("records absent keys as null and deletes them on restore", () => {
    const home = path.join(tmpRoot, "own-absent");
    const file = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ theme: "dark" }));
    const ownershipPath = cursorProxyOwnershipPath(home);
    const result = syncCursorProxySettings({ filePath: file, ownershipPath, proxyPort: 3427 });
    expect(result.previous).toEqual({ "http.proxy": null, "https.proxy": null });
    let data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data["http.proxy"]).toBe("http://127.0.0.1:3427");
    expect(data["https.proxy"]).toBe("http://127.0.0.1:3427");

    const restored = restoreCursorProxySettings({ filePath: file, ownershipPath });
    expect(restored.changed).toBe(true);
    expect(restored.restored.sort()).toEqual(["http.proxy", "https.proxy"]);
    data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data["http.proxy"]).toBeUndefined();
    expect(data["https.proxy"]).toBeUndefined();
    expect(data.theme).toBe("dark");
    expect(fs.existsSync(ownershipPath)).toBe(false);
  });

  test("restores previous values and skips keys the user changed meanwhile", () => {
    const home = path.join(tmpRoot, "own-restore");
    const file = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      "http.proxy": "http://127.0.0.1:9567",
      "https.proxy": "http://127.0.0.1:9567",
      "theme": "dark",
    }));
    const ownershipPath = cursorProxyOwnershipPath(home);
    syncCursorProxySettings({ filePath: file, ownershipPath, proxyPort: 3427 });
    const restored = restoreCursorProxySettings({ filePath: file, ownershipPath });
    expect(restored.changed).toBe(true);
    expect(restored.restored.sort()).toEqual(["http.proxy", "https.proxy"]);
    expect(restored.skipped).toEqual([]);
    let data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data["http.proxy"]).toBe("http://127.0.0.1:9567");
    expect(data["https.proxy"]).toBe("http://127.0.0.1:9567");
    expect(fs.existsSync(ownershipPath)).toBe(false);

    // 重新接管后用户手动改掉 http.proxy，恢复时不能覆盖用户的新值。
    syncCursorProxySettings({ filePath: file, ownershipPath, proxyPort: 3427 });
    data = JSON.parse(fs.readFileSync(file, "utf8"));
    data["http.proxy"] = "http://127.0.0.1:7890";
    fs.writeFileSync(file, JSON.stringify(data));
    const partial = restoreCursorProxySettings({ filePath: file, ownershipPath });
    expect(partial.changed).toBe(true);
    expect(partial.restored).toEqual(["https.proxy"]);
    expect(partial.skipped).toEqual(["http.proxy"]);
    data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data["http.proxy"]).toBe("http://127.0.0.1:7890");
    expect(data["https.proxy"]).toBe("http://127.0.0.1:9567");
    expect(fs.existsSync(ownershipPath)).toBe(true);
  });

  test("does nothing when Cursor settings file is missing", () => {
    const home = path.join(tmpRoot, "own-missing");
    const file = cursorSettingsPath(home);
    const result = syncCursorProxySettings({ filePath: file, ownershipPath: cursorProxyOwnershipPath(home) });
    expect(result.active).toBe(false);
    expect(result.changed).toBe(false);
    expect(fs.existsSync(cursorProxyOwnershipPath(home))).toBe(false);
  });
});

describe("private inference config", () => {
  test("creates the default config only when missing", () => {
    const file = path.join(tmpRoot, "new-config", "private-inference.toml");
    const first = ensurePrivateInferenceConfig({ filePath: file });
    expect(first.created).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(DEFAULT_PRIVATE_INFERENCE_TOML);
    fs.writeFileSync(file, "# user edited\n");
    const second = ensurePrivateInferenceConfig({ filePath: file });
    expect(second.created).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("# user edited\n");
  });
});

describe("ensureIntegration", () => {
  test("owns Cursor proxy settings, creates private config, and checks CA trust", () => {
    const home = path.join(tmpRoot, "integration-home");
    const settings = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({
      "http.proxy": "http://127.0.0.1:3427",
      "http.noProxy": LEGACY_NO_PROXY,
      "theme": "dark",
      "update.mode": "default",
    }));
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args]);
      return Buffer.from("");
    };
    const privatePath = path.join(home, ".config", "magpie", "private-inference.toml");
    const result = ensureIntegration({
      config: { proxyPort: 3427, privateInferenceConfigPath: privatePath, log: () => {} },
      homeDir: home,
      platform: "darwin",
      exec,
      log: () => {},
      certs: { leafCertPath: "/tmp/leaf.crt" },
    });
    expect(result.caTrusted).toBe(true);
    expect(result.settingsChanged).toBe(true);
    expect(result.settingsRemoved.sort()).toEqual(["http.noProxy"]);
    expect(result.settingsBackupPath).toBe(`${settings}${CURSOR_BACKUP_SUFFIX}`);
    expect(fs.existsSync(result.settingsBackupPath)).toBe(true);
    expect(result.cursorProxy.active).toBe(true);
    expect(result.cursorProxy.url).toBe("http://127.0.0.1:3427");
    expect(result.cursorProxy.previous).toEqual({
      "http.proxy": "http://127.0.0.1:3427",
      "https.proxy": null,
    });
    expect(result.privateConfigCreated).toBe(true);
    expect(fs.existsSync(privatePath)).toBe(true);
    expect(result.envApplied).toBe(true);
    expect(result.launchAgentLoaded).toBe(true);
    expect(fs.existsSync(envScriptPath(home))).toBe(true);
    expect(fs.existsSync(launchAgentPlistPath(home))).toBe(true);
    const data = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(data.theme).toBe("dark");
    expect(data["update.mode"]).toBe("default");
    expect(data["http.noProxy"]).toBeUndefined();
    expect(data["http.proxy"]).toBe("http://127.0.0.1:3427");
    expect(data["https.proxy"]).toBe("http://127.0.0.1:3427");
    expect(calls[0][0]).toBe("security");
  });

  test("environment script and LaunchAgent contain no plaintext gateway key", () => {
    const script = buildEnvScript({
      proxyPort: 3427,
      caCertPath: "/tmp/ca.crt",
      privateInferenceConfigPath: "/tmp/private-inference.toml",
    });
    expect(script).toContain("HTTPS_PROXY");
    expect(script).toContain("NO_PROXY");
    expect(script).toContain("CURSOR_PRIVATE_INFERENCE_CONFIG");
    expect(script).toContain("cursor-local.env");
    expect(script).not.toContain("magpie-cursor-local");

    const plist = buildLaunchAgentPlist({
      scriptPath: "/tmp/set-cursor-env.sh",
      logPath: "/tmp/log",
    });
    expect(plist).toContain(LAUNCH_AGENT_LABEL);
    expect(plist).toContain("/tmp/set-cursor-env.sh");
    expect(plist).not.toContain("magpie-cursor-local");
    expect(plist).not.toContain("CURSOR_LOCAL_AGENT_API_KEY");
  });

  test("certificateTrusted returns false when verification fails", () => {
    const exec = () => {
      throw new Error("untrusted");
    };
    expect(certificateTrusted({ leafCertPath: "/tmp/leaf.crt", exec })).toBe(false);
  });

  test("removeIntegration restores the previous Cursor proxy values", () => {
    const home = path.join(tmpRoot, "integration-remove");
    const settings = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({
      "http.proxy": "http://127.0.0.1:9567",
      "https.proxy": "http://127.0.0.1:9567",
      "theme": "dark",
    }));
    const exec = () => Buffer.from("");
    ensureIntegration({
      config: { proxyPort: 3428, privateInferenceConfigPath: path.join(home, "private.toml"), log: () => {} },
      homeDir: home,
      platform: "darwin",
      uid: 501,
      exec,
      log: () => {},
      certs: { leafCertPath: "/tmp/leaf.crt" },
    });
    let data = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(data["http.proxy"]).toBe("http://127.0.0.1:3428");
    expect(data["https.proxy"]).toBe("http://127.0.0.1:3428");
    const removed = removeIntegration({ homeDir: home, platform: "darwin", uid: 501, exec, log: () => {} });
    expect(removed.envUnset).toBe(true);
    expect(removed.settingsChanged).toBe(true);
    expect(removed.settingsRestored.sort()).toEqual(["http.proxy", "https.proxy"]);
    data = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(data["http.proxy"]).toBe("http://127.0.0.1:9567");
    expect(data["https.proxy"]).toBe("http://127.0.0.1:9567");
    expect(data.theme).toBe("dark");
  });
});
