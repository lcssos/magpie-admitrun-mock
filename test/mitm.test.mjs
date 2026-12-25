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
