import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { ensureCertificates } from "../lib/ca.mjs";
import { decodeStringField } from "../lib/proto.mjs";
import { startMitmProxy } from "../lib/mitm-proxy.mjs";

function connectTunnel(proxyPort, host, port = 443) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => {
      socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const head = buf.subarray(0, idx).toString();
      const rest = buf.subarray(idx + 4);
      socket.off("data", onData);
      if (!head.startsWith("HTTP/1.1 200")) {
        socket.destroy();
        reject(new Error(`tunnel failed: ${head}`));
        return;
      }
      if (rest.length) socket.unshift(rest);
      resolve(socket);
    };
    socket.on("data", onData);
    socket.on("error", reject);
  });
}

function tlsOverTunnel(socket, ca, servername, alpn) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect(
      { socket, servername, ca, ALPNProtocols: alpn },
      () => resolve(tlsSocket),
    );
    tlsSocket.on("error", reject);
  });
}

async function h2Request(proxyPort, ca, { host = "api2.cursor.sh", path: requestPath, method = "GET", headers = {}, body } = {}) {
  const raw = await connectTunnel(proxyPort, host);
  const tlsSocket = await tlsOverTunnel(raw, ca, host, ["h2"]);
  const peer = tlsSocket.getPeerCertificate();
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://${host}`, {
      createConnection: () => tlsSocket,
    });
    const req = client.request({ ":method": method, ":path": requestPath, ...headers });
    let status;
    let responseHeaders = {};
    const chunks = [];
    req.on("response", (h) => {
      responseHeaders = h;
      status = h[":status"];
    });
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const out = {
        status,
        headers: responseHeaders,
        body: Buffer.concat(chunks),
        peer,
      };
      client.close();
      resolve(out);
    });
    req.on("error", (error) => {
      client.close();
      reject(error);
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function h1Request(proxyPort, ca, { host = "api2.cursor.sh", path: requestPath, method = "GET", headers = {}, body } = {}) {
  const raw = await connectTunnel(proxyPort, host);
  const tlsSocket = await tlsOverTunnel(raw, ca, host, ["http/1.1"]);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port: 443,
        path: requestPath,
        method,
        headers: { host, ...headers },
        agent: undefined,
        createConnection: () => tlsSocket,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("MITM proxy", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-mitm-test-"));
  const certs = ensureCertificates({ caDir: tmpDir, apiHost: "api2.cursor.sh", log: () => {} });
  let proxy;
  let logs;

  beforeAll(async () => {
    logs = [];
    proxy = await startMitmProxy({
      proxyPort: 0,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      log: (line) => logs.push(line),
    });
  });

  afterAll(() => {
    proxy?.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("AdmitRun over HTTP/2 returns proto with usage_uuid and metadata", async () => {
    const res = await h2Request(proxy.port, certs.caCert, {
      path: "/aiserver.v1.PrivateInferenceService/AdmitRun",
      method: "POST",
      headers: { "content-type": "application/proto" },
      body: Buffer.from([0x0a, 0x00]),
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/proto");
    expect(res.body.length).toBeGreaterThanOrEqual(38);
    expect(res.body[0]).toBe(0x0a);
    expect(res.body[1]).toBe(0x24);
    const uuid = decodeStringField(res.body, 1);
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(res.peer.subjectaltname || "").toContain("DNS:api2.cursor.sh");
  });

  test("AdmitRun over HTTP/1.1 returns the same mock response", async () => {
    const res = await h1Request(proxy.port, certs.caCert, {
      path: "/aiserver.v1.PrivateInferenceService/AdmitRun",
      method: "POST",
      headers: { "content-type": "application/proto" },
      body: Buffer.from([0x0a, 0x00]),
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/proto");
    expect(res.body.length).toBeGreaterThanOrEqual(38);
    expect(res.body[0]).toBe(0x0a);
    expect(res.body[1]).toBe(0x24);
  });

  test("ReportUsage over HTTP/2 returns empty proto", async () => {
    const res = await h2Request(proxy.port, certs.caCert, {
      path: "/aiserver.v1.PrivateInferenceService/ReportUsage",
      method: "POST",
      headers: { "content-type": "application/proto" },
      body: Buffer.from([0x0a, 0x00]),
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/proto");
    expect(res.body.length).toBe(0);
  });
});

describe("MITM upstream forwarding", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-upstream-test-"));
  const certs = ensureCertificates({ caDir: tmpDir, apiHost: "api2.cursor.sh", log: () => {} });
  let upstream;
  let upstreamPort;
  let proxy;
  let logs;
  let captured;

  beforeAll(async () => {
    captured = {};
    upstream = http2.createSecureServer({ key: certs.leafKey, cert: certs.leafCert });
    upstream.on("stream", (stream, headers) => {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", () => {
        captured = {
          method: headers[":method"],
          path: headers[":path"],
          authorization: headers["authorization"],
          xRequestId: headers["x-request-id"],
          body: Buffer.concat(chunks).toString(),
        };
        const payload = JSON.stringify({
          method: headers[":method"],
          path: headers[":path"],
          authorization: headers["authorization"],
          body: Buffer.concat(chunks).toString(),
        });
        stream.respond({
          ":status": 200,
          "content-type": "application/json",
          "x-upstream": "mock",
        });
        stream.end(payload);
      });
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = upstream.address().port;
    logs = [];
    proxy = await startMitmProxy({
      proxyPort: 0,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      upstreamUrl: `https://127.0.0.1:${upstreamPort}`,
      upstreamServername: "api2.cursor.sh",
      upstreamCa: certs.caCert,
      log: (line) => logs.push(line),
    });
  });

  afterAll(() => {
    proxy?.stop();
    try {
      upstream?.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("forwards non-mock api2 requests to upstream with headers and body", async () => {
    const secret = "test-secret-token";
    const res = await h2Request(proxy.port, certs.caCert, {
      path: "/v1/test/path?x=1&y=two",
      method: "POST",
      headers: {
        "authorization": `Bearer ${secret}`,
        "x-request-id": "req-123",
        "content-type": "application/json",
      },
      body: Buffer.from('{"hello":"world"}'),
    });
    expect(res.status).toBe(200);
    expect(res.headers["x-upstream"]).toBe("mock");
    const data = JSON.parse(res.body.toString());
    expect(data.method).toBe("POST");
    expect(data.path).toBe("/v1/test/path?x=1&y=two");
    expect(data.authorization).toBe(`Bearer ${secret}`);
    expect(data.body).toBe('{"hello":"world"}');
    expect(captured.xRequestId).toBe("req-123");
    expect(logs.join("\n")).not.toContain(secret);
  });

  test("returns 502 when upstream is unreachable", async () => {
    const temp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("unused") });
    const deadPort = temp.port;
    temp.stop(true);
    const broken = await startMitmProxy({
      proxyPort: 0,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      upstreamUrl: `https://127.0.0.1:${deadPort}`,
      upstreamServername: "api2.cursor.sh",
      upstreamCa: certs.caCert,
      log: () => {},
    });
    try {
      const res = await h2Request(broken.port, certs.caCert, {
        path: "/v1/fail",
        method: "POST",
        body: Buffer.from("x"),
      });
      expect(res.status).toBe(502);
    } finally {
      broken.stop();
    }
  });
});

describe("MITM direct tunnel for non-api hosts", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-tunnel-test-"));
  let echo;
  let echoPort;
  let proxy;

  beforeAll(async () => {
    echo = net.createServer((socket) => {
      socket.on("data", (chunk) => socket.write(chunk));
    });
    await new Promise((resolve) => echo.listen(0, "127.0.0.1", resolve));
    echoPort = echo.address().port;
    proxy = await startMitmProxy({
      proxyPort: 0,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      log: () => {},
    });
  });

  afterAll(() => {
    proxy?.stop();
    try {
      echo?.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("CONNECT to a non-api host is tunneled directly without TLS interception", async () => {
    const socket = await connectTunnel(proxy.port, "127.0.0.1", echoPort);
    const echoed = await new Promise((resolve, reject) => {
      socket.once("data", (chunk) => resolve(chunk.toString()));
      socket.once("error", reject);
      socket.write("ping");
    });
    expect(echoed).toBe("ping");
    socket.destroy();
  });
});

describe("MITM upstream proxy and loop avoidance", () => {
  let tmpDir;
  let certs;
  let upstream;
  let upstreamPort;
  let upstreamProxy;
  let upstreamProxyPort;
  let proxyHits;
  let proxy;
  let logs;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-upstream-proxy-test-"));
    certs = ensureCertificates({ caDir: tmpDir, apiHost: "api2.cursor.sh", log: () => {} });
    proxyHits = [];
    upstream = http2.createSecureServer({
      key: certs.leafKey,
      cert: certs.leafCert,
      allowHTTP1: true,
    });
    upstream.on("stream", (stream, headers) => {
      stream.respond({ ":status": 200, "content-type": "application/json" });
      stream.end(JSON.stringify({ h2: headers[":path"] }));
    });
    upstream.on("request", (req, res) => {
      // Bun 在 allowHTTP1 的 HTTP/2 服务上会同时触发 stream 与 request；
      // HTTP/2 请求已由 stream 处理器响应，这里只处理 HTTP/1.1。
      if (req.httpVersionMajor >= 2 || req.headers[":method"] !== undefined) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ h1: req.url }));
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = upstream.address().port;

    // 伪造 HTTP CONNECT 上游代理（模拟本机 Clash 端口），记录隧道目标。
    upstreamProxy = http.createServer();
    upstreamProxy.on("connect", (req, clientSocket, head) => {
      proxyHits.push(req.url);
      const i = req.url.lastIndexOf(":");
      const host = req.url.slice(0, i);
      const port = Number(req.url.slice(i + 1));
      const target = net.connect(port, host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) target.write(head);
        clientSocket.pipe(target);
        target.pipe(clientSocket);
      });
      target.on("error", () => {
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          clientSocket.destroy();
        }
      });
      clientSocket.on("error", () => target.destroy());
    });
    await new Promise((resolve) => upstreamProxy.listen(0, "127.0.0.1", resolve));
    upstreamProxyPort = upstreamProxy.address().port;

    logs = [];
    proxy = await startMitmProxy({
      proxyPort: 0,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      upstreamUrl: `https://127.0.0.1:${upstreamPort}`,
      upstreamServername: "api2.cursor.sh",
      upstreamCa: certs.caCert,
      upstreamProxy: `http://127.0.0.1:${upstreamProxyPort}`,
      log: (line) => logs.push(line),
    });
  });

  afterAll(() => {
    proxy?.stop();
    try {
      upstream?.close();
    } catch {
      // ignore
    }
    try {
      upstreamProxy?.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("routes HTTP/2 api upstream through upstreamProxy", async () => {
    const before = proxyHits.length;
    const res = await h2Request(proxy.port, certs.caCert, {
      path: "/v1/via-proxy-h2",
      method: "POST",
      body: Buffer.from("x"),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body.toString())).toEqual({ h2: "/v1/via-proxy-h2" });
    expect(proxyHits.slice(before)).toContain(`127.0.0.1:${upstreamPort}`);
  });

  test("routes HTTP/1.1 api upstream through upstreamProxy", async () => {
    const before = proxyHits.length;
    const res = await h1Request(proxy.port, certs.caCert, {
      path: "/v1/via-proxy-h1",
      method: "POST",
      body: Buffer.from("y"),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body.toString())).toEqual({ h1: "/v1/via-proxy-h1" });
    expect(proxyHits.slice(before)).toContain(`127.0.0.1:${upstreamPort}`);
  });

  test("passes createConnection to http2.connect even when env proxy points at the plugin", async () => {
    const originalConnect = http2.connect;
    const calls = [];
    const oldHttpsProxy = process.env.HTTPS_PROXY;
    const oldMagpieProxy = process.env.MAGPIE_HTTPS_PROXY;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
    process.env.MAGPIE_HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
    http2.connect = function connect(authority, options, listener) {
      calls.push({ authority: String(authority), hasCreateConnection: typeof options?.createConnection === "function" });
      if (typeof options?.createConnection !== "function") {
        throw new Error("upstream http2.connect would be hijacked by magpie host proxy");
      }
      return originalConnect.call(this, authority, options, listener);
    };
    try {
      const res = await h2Request(proxy.port, certs.caCert, {
        path: "/v1/no-loop",
        method: "POST",
        body: Buffer.from("z"),
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body.toString())).toEqual({ h2: "/v1/no-loop" });
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.hasCreateConnection)).toBe(true);
    } finally {
      http2.connect = originalConnect;
      if (oldHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = oldHttpsProxy;
      if (oldMagpieProxy === undefined) delete process.env.MAGPIE_HTTPS_PROXY;
      else process.env.MAGPIE_HTTPS_PROXY = oldMagpieProxy;
    }
  });
});

describe("MITM port bind retry", () => {
  test("retries until a busy port is released", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-retry-test-"));
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = blocker.address().port;
    const logs = [];
    const pending = startMitmProxy({
      proxyPort: port,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      bindRetryMs: 3000,
      log: (line) => logs.push(line),
    });
    setTimeout(() => blocker.close(), 350);
    try {
      const proxy = await pending;
      expect(proxy.port).toBe(port);
      expect(logs.join("\n")).toContain(`proxy port ${port} busy, retrying`);
      proxy.stop();
    } finally {
      try {
        blocker.close();
      } catch {
        // ignore
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("closes temporary TLS server when bind retries are exhausted", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-retry-fail-test-"));
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = blocker.address().port;
    try {
      const error = await startMitmProxy({
        proxyPort: port,
        caDir: tmpDir,
        apiHost: "api2.cursor.sh",
        bindRetryMs: 300,
        log: () => {},
      }).then(() => null, (e) => e);
      expect(error).toBeInstanceOf(Error);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
    // 清理后同一端口可以重新绑定，且没有遗留的临时 TLS server 影响启动。
    const proxy = await startMitmProxy({
      proxyPort: port,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      bindRetryMs: 0,
      log: () => {},
    });
    try {
      expect(proxy.port).toBe(port);
    } finally {
      proxy.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rolling reload can bind the same port concurrently via reusePort", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "admitrun-reuseport-test-"));
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const first = await startMitmProxy({
      proxyPort: port,
      caDir: tmpDir,
      apiHost: "api2.cursor.sh",
      log: () => {},
    });
    let second;
    try {
      // 模拟 magpie 滚动重载：新宿主在旧宿主退出前即可绑定同一个固定端口。
      second = await startMitmProxy({
        proxyPort: port,
        caDir: tmpDir,
        apiHost: "api2.cursor.sh",
        log: () => {},
      });
      expect(second.port).toBe(port);
    } finally {
      second?.stop();
      first.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
