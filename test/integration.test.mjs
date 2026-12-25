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
  cursorSettingsPath,
  DEFAULT_PRIVATE_INFERENCE_TOML,
  ensureIntegration,
  ensurePrivateInferenceConfig,
  envScriptPath,
  LAUNCH_AGENT_LABEL,
  launchAgentPlistPath,
  LEGACY_NO_PROXY,
} from "../lib/integration.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-integration-test-"));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

describe("config options", () => {
  test("parses manageEnvironment and optional upstreamProxy", () => {
    const c = resolveConfig({
      proxyPort: 4000,
      manageEnvironment: "false",
      upstreamProxy: "127.0.0.1:8888",
      log: () => {},
    });
    expect(c.proxyPort).toBe(4000);
    expect(c.manageEnvironment).toBe(false);
    expect(c.upstreamProxy).toBe("http://127.0.0.1:8888");
  });

  test("upstreamProxy defaults to direct", () => {
    const c = resolveConfig({ log: () => {} });
    expect(c.upstreamProxy).toBe("");
    expect(c.manageEnvironment).toBe(true);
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
  test("cleans legacy settings, creates private config, and checks CA trust", () => {
    const home = path.join(tmpRoot, "integration-home");
    const settings = cursorSettingsPath(home);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({
      "http.proxy": "http://127.0.0.1:3427",
      "http.noProxy": LEGACY_NO_PROXY,
      "theme": "dark",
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
    expect(result.settingsRemoved.sort()).toEqual(["http.noProxy", "http.proxy"]);
    expect(result.privateConfigCreated).toBe(true);
    expect(fs.existsSync(privatePath)).toBe(true);
    expect(result.envApplied).toBe(true);
    expect(result.launchAgentLoaded).toBe(true);
    expect(fs.existsSync(envScriptPath(home))).toBe(true);
    expect(fs.existsSync(launchAgentPlistPath(home))).toBe(true);
    const data = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(data.theme).toBe("dark");
    expect(data["http.proxy"]).toBeUndefined();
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
});
