import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { ensureCertificates, DEFAULT_API_HOST, DEFAULT_CA_DIR } from "./ca.mjs";
import { decodeStringField, encodeAdmitRunResponse, encodeEmptyProto } from "./proto.mjs";

const ADMIT_PATH = "/aiserver.v1.PrivateInferenceService/AdmitRun";
const REPORT_USAGE_PATH = "/aiserver.v1.PrivateInferenceService/ReportUsage";
// magpie 的插件加载超时为 20s：重试窗口需小于该值；正常滚动重载依赖 reusePort
// 允许新旧插件宿主短暂同时监听同一端口。
const DEFAULT_BIND_RETRY_MS = 15000;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function pathnameOf(value) {
  if (typeof value !== "string") return "/";
  const i = value.indexOf("?");
  return i === -1 ? value : value.slice(0, i);
}

function filterHeaders(headers, { forH2 = false } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (!forH2 && lower === "host") continue;
    out[key] = value;
  }
  return out;
}

function filterResponseHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === "content-length") continue;
    out[key] = value;
  }
  return out;
}

function parseConnectTarget(target) {
  if (typeof target !== "string" || target.length === 0) return undefined;
  if (target.startsWith("[")) {
    const end = target.indexOf("]");
    if (end === -1) return undefined;
    const host = target.slice(1, end);
    const rest = target.slice(end + 1);
    const port = rest.startsWith(":") ? Number(rest.slice(1)) : 443;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
    return { host, port };
  }
  const i = target.lastIndexOf(":");
  if (i === -1) return { host: target, port: 443 };
  const host = target.slice(0, i);
  const port = Number(target.slice(i + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  return { host, port };
}

function authorityFor(host, port) {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${h}:${port}`;
}

function normalizeHost(hostname) {
  return String(hostname || "").replace(/^\[|\]$/g, "");
}

// 建立一条不经过任何环境代理的 TCP 连接。
function connectTcp(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const onError = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("connect", () => {
      socket.removeListener("error", onError);
      resolve(socket);
    });
    socket.once("error", onError);
  });
}

// 连接 https:// 形式的上游代理本身（尚未发送 CONNECT）。
function connectTlsProxy(proxyUrl) {
  const port = Number(proxyUrl.port) || 443;
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: proxyUrl.hostname, port, servername: proxyUrl.hostname },
      () => {
        socket.removeListener("error", onError);
        resolve(socket);
      },
    );
    const onError = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.once("error", onError);
  });
}

// 通过 HTTP/HTTPS 上游代理发送 CONNECT，返回已打通的隧道 socket；
// 代理响应后附带的多余字节通过 unshift 放回，供 TLS/HTTP 继续读取。
async function openProxyTunnel(proxyUrl, targetHost, targetPort) {
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
  const proxySocket = proxyUrl.protocol === "https:"
    ? await connectTlsProxy(proxyUrl)
    : await connectTcp(proxyUrl.hostname, proxyPort);
  const authority = authorityFor(targetHost, targetPort);
  return await new Promise((resolve, reject) => {
    let responseBuf = Buffer.alloc(0);
    let settled = false;
    const cleanup = () => {
      proxySocket.off("data", onData);
      proxySocket.off("error", onError);
      proxySocket.off("close", onClose);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      proxySocket.destroy();
      reject(error);
    };
    const onClose = () => fail(new Error("upstream proxy closed the connection"));
    const onError = (error) => fail(error);
    const onData = (chunk) => {
      responseBuf = Buffer.concat([responseBuf, chunk]);
      const idx = responseBuf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const headText = responseBuf.subarray(0, idx).toString("latin1");
      const rest = responseBuf.subarray(idx + 4);
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(headText.split("\r\n")[0] || "");
      if (!match || match[1] !== "200") {
        fail(new Error(`upstream proxy refused CONNECT ${authority}`));
        return;
      }
      settled = true;
      cleanup();
      if (rest.length) proxySocket.unshift(rest);
      resolve(proxySocket);
    };
    proxySocket.on("data", onData);
    proxySocket.once("error", onError);
    proxySocket.once("close", onClose);
    proxySocket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
}

// 打开到目标的上游 socket：直连或经上游代理 CONNECT，需要时再包一层 TLS。
// 全部使用显式 socket，避免 Bun/magpie 宿主把上游请求改走进程环境代理（防止自循环）。
async function openUpstreamSocket({ proxyUrl, host, port, useTls, servername, ca, alpn }) {
  const raw = proxyUrl
    ? await openProxyTunnel(proxyUrl, host, port)
    : await connectTcp(host, port);
  if (!useTls) return raw;
  return await new Promise((resolve, reject) => {
    const options = { socket: raw, servername: servername || host };
    if (ca) options.ca = ca;
    if (alpn) options.ALPNProtocols = alpn;
    const secure = tls.connect(options, () => {
      secure.removeListener("error", onError);
      resolve(secure);
    });
    const onError = (error) => {
      secure.destroy();
      raw.destroy();
      reject(error);
    };
    secure.once("error", onError);
  });
}

export function startMitmProxy(options = {}) {
  const apiHost = String(options.apiHost ?? DEFAULT_API_HOST).toLowerCase();
  const proxyPort = Number(options.proxyPort ?? 3427);
  const caDir = options.caDir ?? DEFAULT_CA_DIR;
  const log = typeof options.log === "function" ? options.log : (line) => console.log(line);
  const upstreamUrl = options.upstreamUrl ?? `https://${apiHost}`;
  const upstreamCa = options.upstreamCa;
  const upstreamServername = options.upstreamServername;
  const upstreamProxy = options.upstreamProxy ? String(options.upstreamProxy).replace(/\/+$/, "") : "";
  const proxyUrl = upstreamProxy ? new URL(upstreamProxy) : undefined;
  const bindRetryMs = options.bindRetryMs === undefined
    ? DEFAULT_BIND_RETRY_MS
    : Math.max(0, Number(options.bindRetryMs) || 0);
  const certs = ensureCertificates({ caDir, apiHost, log });

  let upstreamSession;
  let upstreamSessionPromise;
  let tlsPort = 0;
  // 记录插件主动建立的上游 socket，stop 时统一关闭，避免遗留连接。
  const activeSockets = new Set();
  function trackSocket(socket) {
    activeSockets.add(socket);
    const drop = () => activeSockets.delete(socket);
    socket.once("close", drop);
    socket.once("error", drop);
    return socket;
  }

  function getUpstreamSession() {
    if (upstreamSession && !upstreamSession.closed && !upstreamSession.destroyed) {
      return Promise.resolve(upstreamSession);
    }
    if (!upstreamSessionPromise) {
      const promise = (async () => {
        const target = new URL(upstreamUrl);
        const useTls = target.protocol === "https:";
        const host = normalizeHost(target.hostname);
        const port = Number(target.port || (useTls ? 443 : 80));
        const socket = trackSocket(await openUpstreamSocket({
          proxyUrl,
          host,
          port,
          useTls,
          servername: upstreamServername || host,
          ca: upstreamCa,
          alpn: useTls ? ["h2"] : undefined,
        }));
        // 显式传入 createConnection：既使用已建立的直连/上游代理 socket，
        // 也让 magpie 插件宿主跳过它的全局代理改写（宿主检测到 createConnection
        // 时不再把 http2.connect 走 MAGPIE_HTTPS_PROXY），避免上游请求打回 3427。
        const session = http2.connect(upstreamUrl, { createConnection: () => socket });
        session.on("error", (error) => {
          log(`[admitrun-mock] upstream h2 session error: ${error?.message || error}`);
        });
        session.on("close", () => {
          if (upstreamSession === session) upstreamSession = undefined;
          if (upstreamSessionPromise === promise) upstreamSessionPromise = undefined;
          socket.destroy();
        });
        upstreamSession = session;
        return session;
      })().catch((error) => {
        upstreamSessionPromise = undefined;
        throw error;
      });
      upstreamSessionPromise = promise;
    }
    return upstreamSessionPromise;
  }

  function mockBodyFor(pathname, modelName) {
    if (pathname === ADMIT_PATH) {
      const usageUuid = crypto.randomUUID();
      return { body: encodeAdmitRunResponse(usageUuid, { modelName }), usageUuid };
    }
    if (pathname === REPORT_USAGE_PATH) {
      return { body: encodeEmptyProto() };
    }
    return undefined;
  }

  function isMockPath(pathname) {
    return pathname === ADMIT_PATH || pathname === REPORT_USAGE_PATH;
  }

  async function handleH1(req, res) {
    // Bun may emit both 'stream' and 'request' for an HTTP/2 connection when
    // allowHTTP1 is on. HTTP/2 requests carry pseudo-headers and are handled
    // by handleH2 only.
    if (req.httpVersionMajor >= 2 || req.headers[":method"] !== undefined) return;
    const pathname = pathnameOf(req.url);
    const method = (req.method || "GET").toUpperCase();
    if (method === "POST" && isMockPath(pathname)) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const modelName = decodeStringField(Buffer.concat(chunks), 1) || "cursor";
        const mock = mockBodyFor(pathname, modelName);
        log(`[admitrun-mock] MITM ${method} ${pathname} -> 200 (mock${mock.usageUuid ? `, usage_uuid=${mock.usageUuid}` : ""})`);
        res.writeHead(200, {
          "content-type": "application/proto",
          "content-length": String(mock.body.length),
        });
        res.end(Buffer.from(mock.body));
      });
      req.on("error", () => {});
      return;
    }

    const target = new URL(req.url || "/", upstreamUrl);
    const headers = filterHeaders(req.headers);
    headers.host = target.host;
    headers.connection = "close";
    const useTls = target.protocol === "https:";
    const host = normalizeHost(target.hostname);
    const port = Number(target.port || (useTls ? 443 : 80));
    let socket;
    try {
      socket = trackSocket(await openUpstreamSocket({
        proxyUrl,
        host,
        port,
        useTls,
        servername: upstreamServername || host,
        ca: upstreamCa,
        alpn: useTls ? ["http/1.1"] : undefined,
      }));
    } catch (error) {
      log(`[admitrun-mock] MITM ${method} ${pathname} -> 502 (proxy error: ${error?.message || error})`);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
      return;
    }
    if (res.destroyed) {
      socket.destroy();
      return;
    }
    const upstreamReq = http.request(
      {
        host: target.hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        agent: undefined,
        createConnection: () => socket,
      },
      (upstreamRes) => {
        log(`[admitrun-mock] MITM ${method} ${pathname} -> ${upstreamRes.statusCode} (proxy)`);
        res.writeHead(upstreamRes.statusCode || 502, filterResponseHeaders(upstreamRes.headers));
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", (error) => {
      log(`[admitrun-mock] MITM ${method} ${pathname} -> 502 (proxy error: ${error?.message || error})`);
      socket.destroy();
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
    });
    req.on("error", () => {
      upstreamReq.destroy();
      socket.destroy();
    });
    req.pipe(upstreamReq);
  }

  async function handleH2(stream, headers) {
    const pathname = pathnameOf(headers[":path"]);
    const method = String(headers[":method"] || "GET").toUpperCase();

    if (method === "POST" && isMockPath(pathname)) {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", () => {
        if (stream.destroyed) return;
        const modelName = decodeStringField(Buffer.concat(chunks), 1) || "cursor";
        const mock = mockBodyFor(pathname, modelName);
        log(`[admitrun-mock] MITM ${method} ${pathname} -> 200 (mock${mock.usageUuid ? `, usage_uuid=${mock.usageUuid}` : ""})`);
        stream.respond({
          ":status": 200,
          "content-type": "application/proto",
          "content-length": String(mock.body.length),
        });
        stream.end(Buffer.from(mock.body));
      });
      stream.on("error", () => {});
      return;
    }

    let responded = false;
    const respond502 = (error) => {
      if (responded || stream.destroyed) return;
      responded = true;
      log(`[admitrun-mock] MITM ${method} ${pathname} -> 502 (proxy error: ${error?.message || error})`);
      try {
        stream.respond({ ":status": 502, "content-type": "application/json" });
        stream.end(JSON.stringify({ error: "upstream_unreachable" }));
      } catch {
        stream.destroy();
      }
    };

    // 先挂接客户端请求数据：等待上游连接/session 就绪期间到达的 body 先缓存，
    // 就绪后再写入 upstreamReq，避免丢失数据导致上游流未 end。
    let upstreamReq = null;
    let clientEnded = false;
    const pendingChunks = [];
    stream.on("data", (chunk) => {
      if (upstreamReq) upstreamReq.write(chunk);
      else pendingChunks.push(chunk);
    });
    stream.on("end", () => {
      clientEnded = true;
      if (upstreamReq) upstreamReq.end();
    });
    stream.on("error", (error) => {
      try {
        upstreamReq?.close();
      } catch {
        // ignore
      }
      respond502(error);
    });

    let session;
    try {
      session = await getUpstreamSession();
    } catch (error) {
      respond502(error);
      return;
    }
    if (responded || stream.destroyed) return;

    const upstreamHeaders = {};
    for (const [key, value] of Object.entries(headers)) {
      const lower = key.toLowerCase();
      if (lower.startsWith(":")) continue;
      if (HOP_BY_HOP.has(lower)) continue;
      upstreamHeaders[key] = value;
    }
    upstreamHeaders[":method"] = method;
    upstreamHeaders[":path"] = headers[":path"] || "/";
    upstreamHeaders[":scheme"] = "https";
    upstreamHeaders[":authority"] = new URL(upstreamUrl).host;

    try {
      upstreamReq = session.request(upstreamHeaders);
    } catch (error) {
      respond502(error);
      return;
    }

    upstreamReq.on("response", (responseHeaders) => {
      if (responded || stream.destroyed) return;
      responded = true;
      const out = {};
      for (const [key, value] of Object.entries(responseHeaders)) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP.has(lower)) continue;
        out[key] = value;
      }
      log(`[admitrun-mock] MITM ${method} ${pathname} -> ${out[":status"]} (proxy)`);
      try {
        stream.respond(out);
      } catch (error) {
        respond502(error);
      }
    });
    upstreamReq.on("data", (chunk) => {
      if (!stream.destroyed) stream.write(chunk);
    });
    upstreamReq.on("end", () => {
      if (!stream.destroyed) stream.end();
    });
    upstreamReq.on("error", respond502);

    for (const chunk of pendingChunks) upstreamReq.write(chunk);
    pendingChunks.length = 0;
    if (clientEnded) upstreamReq.end();
  }

  async function handleProxyRequest(req, res) {
    // Plain HTTP proxy request (absolute-form). Cursor's HTTPS traffic uses
    // CONNECT; this path keeps non-HTTPS requests working without a proxy chain.
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("absolute-form HTTP proxy request required");
      return;
    }
    if (target.protocol !== "http:") {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("unsupported proxy request");
      return;
    }
    const pathname = pathnameOf(req.url);
    const proxyMode = Boolean(proxyUrl);
    const mode = proxyMode ? "upstream" : "direct";
    const host = normalizeHost(target.hostname);
    const port = Number(target.port || 80);
    let socket;
    try {
      socket = trackSocket(await openUpstreamSocket({ proxyUrl, host, port, useTls: false }));
    } catch (error) {
      log(`[admitrun-mock] PROXY ${req.method} ${pathname} -> 502 (${mode} error: ${error?.message || error})`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
      return;
    }
    const headers = { ...filterHeaders(req.headers), host: target.host, connection: "close" };
    const upstreamReq = http.request(
      {
        host: target.hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
        agent: undefined,
        createConnection: () => socket,
      },
      (upstreamRes) => {
        log(`[admitrun-mock] PROXY ${req.method} ${pathname} -> ${upstreamRes.statusCode} (${mode})`);
        res.writeHead(upstreamRes.statusCode || 502, filterResponseHeaders(upstreamRes.headers));
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", (error) => {
      log(`[admitrun-mock] PROXY ${req.method} ${pathname} -> 502 (${mode} error: ${error?.message || error})`);
      socket.destroy();
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
    });
    req.on("error", () => {
      upstreamReq.destroy();
      socket.destroy();
    });
    req.pipe(upstreamReq);
  }

  const tlsServer = http2.createSecureServer({
    key: certs.leafKey,
    cert: certs.leafCert,
    ALPNProtocols: ["h2", "http/1.1"],
    allowHTTP1: true,
  });
  tlsServer.on("stream", (stream, headers) => {
    handleH2(stream, headers).catch((error) => {
      log(`[admitrun-mock] MITM h2 handler error: ${error?.message || error}`);
      try {
        stream.respond({ ":status": 502, "content-type": "application/json" });
        stream.end(JSON.stringify({ error: "upstream_unreachable" }));
      } catch {
        stream.destroy();
      }
    });
  });
  tlsServer.on("request", (req, res) => {
    handleH1(req, res).catch((error) => {
      log(`[admitrun-mock] MITM h1 handler error: ${error?.message || error}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
    });
  });
  tlsServer.on("sessionError", (error) => {
    log(`[admitrun-mock] MITM h2 session error: ${error?.message || error}`);
  });
  tlsServer.on("clientError", (error) => {
    log(`[admitrun-mock] MITM tls client error: ${error?.message || error}`);
  });

  const proxyServer = http.createServer((req, res) => {
    handleProxyRequest(req, res).catch((error) => {
      log(`[admitrun-mock] PROXY ${req.method} ${pathnameOf(req.url)} -> 502 (handler error: ${error?.message || error})`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
    });
  });

  proxyServer.on("connect", (req, clientSocket, head) => {
    log(`[admitrun-mock] CONNECT request ${req.url}`);
    const target = parseConnectTarget(req.url);
    if (!target) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const host = target.host.toLowerCase();
    const isApiHost = host === apiHost && target.port === 443;

    if (isApiHost) {
      const upstream = net.connect({ host: "127.0.0.1", port: tlsPort }, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        clientSocket.pipe(upstream);
        upstream.pipe(clientSocket);
      });
      upstream.on("error", (error) => {
        log(`[admitrun-mock] CONNECT ${host}:${target.port} -> 502 (mitm bridge error: ${error?.message || error})`);
        if (!clientSocket.destroyed) {
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          } catch {
            // ignore
          }
        }
        clientSocket.destroy();
      });
      clientSocket.on("error", () => upstream.destroy());
      return;
    }

    if (proxyUrl) {
      openProxyTunnel(proxyUrl, target.host, target.port).then(
        (proxySocket) => {
          if (clientSocket.destroyed) {
            proxySocket.destroy();
            return;
          }
          log(`[admitrun-mock] CONNECT ${host}:${target.port} -> tunnel (upstream)`);
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head?.length) proxySocket.write(head);
          clientSocket.pipe(proxySocket);
          proxySocket.pipe(clientSocket);
          clientSocket.on("error", () => proxySocket.destroy());
          proxySocket.on("error", () => clientSocket.destroy());
          proxySocket.on("close", () => clientSocket.destroy());
          clientSocket.on("close", () => proxySocket.destroy());
        },
        (error) => {
          log(`[admitrun-mock] CONNECT ${host}:${target.port} -> 502 (upstream tunnel error: ${error?.message || error})`);
          if (!clientSocket.destroyed) {
            try {
              clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            } catch {
              // ignore
            }
          }
          clientSocket.destroy();
        },
      );
      return;
    }

    const upstream = net.connect({ host: target.host, port: target.port }, () => {
      log(`[admitrun-mock] CONNECT ${host}:${target.port} -> tunnel (direct)`);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.on("error", (error) => {
      log(`[admitrun-mock] CONNECT ${host}:${target.port} -> 502 (tunnel error: ${error?.message || error})`);
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        } catch {
          // ignore
        }
      }
      clientSocket.destroy();
    });
    clientSocket.on("error", () => upstream.destroy());
  });

  let stopped = false;

  function closeServers() {
    try {
      proxyServer.close();
    } catch {
      // ignore
    }
    try {
      tlsServer.close();
    } catch {
      // ignore
    }
    try {
      upstreamSession?.close();
    } catch {
      // ignore
    }
    upstreamSession = undefined;
    for (const socket of [...activeSockets]) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    closeServers();
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let bindTimer = null;
    const cleanup = () => {
      if (bindTimer) {
        clearTimeout(bindTimer);
        bindTimer = null;
      }
      closeServers();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onTlsError = (error) => fail(error);
    tlsServer.once("error", onTlsError);
    tlsServer.listen(0, "127.0.0.1", () => {
      tlsServer.removeListener("error", onTlsError);
      tlsPort = tlsServer.address().port;
      const startedAt = Date.now();
      let attempt = 0;
      const listenProxy = () => {
        const onError = (error) => {
          proxyServer.removeListener("error", onError);
          const busy = error?.code === "EADDRINUSE" || /in use|address already/i.test(error?.message || "");
          const elapsed = Date.now() - startedAt;
          // 重载期间新旧插件宿主会短暂同时监听同一端口，采用指数退避重试
          // （总计默认 30s，覆盖 magpie 滚动切换窗口），失败时关闭临时 TLS server。
          if (busy && proxyPort !== 0 && bindRetryMs > 0 && elapsed < bindRetryMs) {
            attempt += 1;
            const delay = Math.min(2000, 250 * (2 ** Math.min(attempt - 1, 4)), Math.max(0, bindRetryMs - elapsed));
            log(`[admitrun-mock] proxy port ${proxyPort} busy, retrying (${attempt}, elapsed ${elapsed}ms)`);
            bindTimer = setTimeout(() => {
              bindTimer = null;
              if (!settled) listenProxy();
            }, delay);
            return;
          }
          fail(error);
        };
        proxyServer.once("error", onError);
        // 固定端口使用 reusePort：magpie 滚动重载插件宿主时，新宿主在旧宿主
        // 退出前即可绑定成功（magpie-bun 1.5 在 macOS 支持）；代理端口 0 时不启用。
        const listenOptions = proxyPort === 0
          ? { port: 0, host: "127.0.0.1" }
          : { port: proxyPort, host: "127.0.0.1", reusePort: true };
        proxyServer.listen(listenOptions, () => {
          proxyServer.removeListener("error", onError);
          if (settled) {
            try {
              proxyServer.close();
            } catch {
              // ignore
            }
            return;
          }
          settled = true;
          const actualProxyPort = proxyServer.address().port;
          log(
            `[admitrun-mock] MITM proxy listening on http://127.0.0.1:${actualProxyPort} ` +
            `(apiHost=${apiHost}, ca=${certs.caCertPath}${proxyUrl ? `, upstreamProxy=${upstreamProxy}` : ""})`,
          );
          resolve({
            proxyServer,
            tlsServer,
            get port() {
              return actualProxyPort;
            },
            get tlsPort() {
              return tlsPort;
            },
            caCertPath: certs.caCertPath,
            caCert: certs.caCert,
            certs,
            stop,
          });
        });
      };
      listenProxy();
    });
  });
}
