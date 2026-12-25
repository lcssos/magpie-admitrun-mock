import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const commitMessage = require("../cursor-extension/lib/commit-message.cjs");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-git-commit-test-"));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function readRequestBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

describe("private inference config parsing", () => {
  test("reads base_url from [model_providers.*] and strips trailing slash", () => {
    const toml = [
      "[features]",
      "web_fetch = true",
      "",
      "[model_providers.magpie]",
      'base_url = "http://127.0.0.1:3425/v1/"',
    ].join("\n");
    expect(commitMessage.parsePrivateInferenceBaseUrl(toml)).toBe("http://127.0.0.1:3425/v1");
  });

  test("falls back to default for missing/invalid config", () => {
    expect(commitMessage.parsePrivateInferenceBaseUrl("")).toBe(commitMessage.DEFAULT_BASE_URL);
    expect(commitMessage.parsePrivateInferenceBaseUrl("[model_providers.magpie]\nbase_url = \"ftp://x\"")).toBe(
      commitMessage.DEFAULT_BASE_URL,
    );
    expect(commitMessage.parsePrivateInferenceBaseUrl("[features]\nbase_url = \"http://ignored/v1\"")).toBe(
      commitMessage.DEFAULT_BASE_URL,
    );
  });

  test("loadGatewayConfig reads config path and API key from env or cursor-local.env", () => {
    const home = path.join(tmpRoot, "gateway-home");
    fs.mkdirSync(path.join(home, ".config", "magpie"), { recursive: true });
    const configPath = path.join(home, ".config", "magpie", "private-inference.toml");
    fs.writeFileSync(configPath, '[model_providers.magpie]\nbase_url = "http://127.0.0.1:9999/v1"\n');
    fs.writeFileSync(
      path.join(home, ".config", "magpie", "cursor-local.env"),
      "CURSOR_LOCAL_AGENT_API_KEY=file-key\n",
    );
    const loaded = commitMessage.loadGatewayConfig({ homeDir: home, env: {} });
    expect(loaded.baseUrl).toBe("http://127.0.0.1:9999/v1");
    expect(loaded.apiKey).toBe("file-key");
    const fromEnv = commitMessage.loadGatewayConfig({
      homeDir: home,
      env: { CURSOR_LOCAL_AGENT_API_KEY: "env-key" },
    });
    expect(fromEnv.apiKey).toBe("env-key");
  });
});

describe("prompt and sanitization", () => {
  test("buildCommitPrompt includes recent messages and staged diff", () => {
    const messages = commitMessage.buildCommitPrompt("diff --git a/x b/x\n+hello", ["feat: prior", "fix: bug"]);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("only the commit message");
    expect(messages[1].content).toContain("- feat: prior");
    expect(messages[1].content).toContain("diff --git a/x b/x");
  });

  test("clipDiff truncates oversized diff", () => {
    const clipped = commitMessage.clipDiff("a".repeat(1000), 100);
    expect(clipped.length).toBeLessThan(1000);
    expect(clipped).toContain("diff truncated at 100 characters");
  });

  test("sanitizeCommitMessage removes fences, outer quotes and whitespace", () => {
    expect(commitMessage.sanitizeCommitMessage("  ```\nfix: test\n```  ")).toBe("fix: test");
    expect(commitMessage.sanitizeCommitMessage("\"feat: quoted\"")).toBe("feat: quoted");
    expect(commitMessage.sanitizeCommitMessage("  \n  ")).toBe("");
  });
});

describe("generateCommitMessage", () => {
  test("chooses first listed model, sends prompt and parses content", async () => {
    const requests = [];
    const server = await startServer(async (req, res) => {
      const body = req.method === "POST" ? await readRequestBody(req) : "";
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/v1/models") {
        res.end(JSON.stringify({ data: [{ id: "auto/test-model" }, { id: "other" }] }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        res.end(JSON.stringify({
          choices: [{ message: { content: "```\nfeat: add commit generator\n```" } }],
        }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    try {
      const message = await commitMessage.generateCommitMessage({
        diff: "diff --git a/a b/a\n+new",
        recentMessages: ["fix: old"],
        baseUrl: server.baseUrl,
        apiKey: "test-key",
      });
      expect(message).toBe("feat: add commit generator");
      const modelsRequest = requests.find((r) => r.method === "GET");
      expect(modelsRequest.url).toBe("/v1/models");
      expect(modelsRequest.headers.authorization).toBe("Bearer test-key");
      const chatRequest = requests.find((r) => r.method === "POST");
      expect(chatRequest.url).toBe("/v1/chat/completions");
      const body = JSON.parse(chatRequest.body);
      expect(body.model).toBe("auto/test-model");
      expect(body.stream).toBe(false);
      expect(body.max_tokens).toBe(300);
      expect(body.messages[1].content).toContain("fix: old");
      expect(body.messages[1].content).toContain("+new");
    } finally {
      await server.close();
    }
  });

  test("uses configured model without fetching /v1/models", async () => {
    const requests = [];
    const server = await startServer(async (req, res) => {
      const body = await readRequestBody(req);
      requests.push({ method: req.method, url: req.url, body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "fix: configured model" } }] }));
    });
    try {
      const message = await commitMessage.generateCommitMessage({
        diff: "+x",
        baseUrl: server.baseUrl,
        configuredModel: "my/model",
      });
      expect(message).toBe("fix: configured model");
      expect(requests).toHaveLength(1);
      expect(JSON.parse(requests[0].body).model).toBe("my/model");
    } finally {
      await server.close();
    }
  });

  test("reports HTTP errors and empty content", async () => {
    let mode = "error";
    const server = await startServer(async (req, res) => {
      await readRequestBody(req);
      res.setHeader("content-type", "application/json");
      if (mode === "error") {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "boom" }));
      } else {
        res.end(JSON.stringify({ choices: [{ message: { content: "   " } }] }));
      }
    });
    try {
      await expect(commitMessage.generateCommitMessage({
        diff: "+x",
        baseUrl: server.baseUrl,
        configuredModel: "m",
      })).rejects.toThrow(/magpie gateway HTTP 500/);
      mode = "empty";
      await expect(commitMessage.generateCommitMessage({
        diff: "+x",
        baseUrl: server.baseUrl,
        configuredModel: "m",
      })).rejects.toThrow(/empty commit message/);
    } finally {
      await server.close();
    }
  });

  test("rejects empty diff", async () => {
    await expect(commitMessage.generateCommitMessage({ diff: "  " })).rejects.toThrow(/No staged diff/);
  });

  test("resolveModel falls back to default model when /models fails", async () => {
    const model = await commitMessage.resolveModel({
      baseUrl: "http://127.0.0.1:1/v1",
      requestJsonImpl: async () => {
        throw new Error("unreachable");
      },
    });
    expect(model).toBe(commitMessage.DEFAULT_MODEL_FALLBACK);
  });
});
