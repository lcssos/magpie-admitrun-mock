import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { ensureCertificates, DEFAULT_API_HOST, DEFAULT_CA_DIR } from "./ca.mjs";
import { decodeStringField, encodeAdmitRunResponse, encodeEmptyProto } from "./proto.mjs";

const ADMIT_PATH = "/aiserver.v1.PrivateInferenceService/AdmitRun";
const REPORT_USAGE_PATH = "/aiserver.v1.PrivateInferenceService/ReportUsage";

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
  const certs = ensureCertificates({ caDir, apiHost, log });

  let upstreamSession;
  let tlsPort = 0;

  function getUpstreamSession() {
    if (upstreamSession && !upstreamSession.closed && !upstreamSession.destroyed) {
      return upstreamSession;
    }
    const connectOptions = {};
    if (upstreamCa) connectOptions.ca = upstreamCa;
    if (upstreamServername) connectOptions.servername = upstreamServername;
    upstreamSession = http2.connect(upstreamUrl, connectOptions);
    upstreamSession.on("error", (error) => {
      log(`[admitrun-mock] upstream h2 session error: ${error?.message || error}`);
      if (upstreamSession?.closed || upstreamSession?.destroyed) upstreamSession = undefined;
    });
    upstreamSession.on("close", () => {
      upstreamSession = undefined;
    });
    return upstreamSession;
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

  function handleH1(req, res) {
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
    const upstreamReq = https.request(
      {
        host: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        servername: upstreamServername || target.hostname,
        ...(upstreamCa ? { ca: upstreamCa } : {}),
      },
      (upstreamRes) => {
        log(`[admitrun-mock] MITM ${method} ${pathname} -> ${upstreamRes.statusCode} (proxy)`);
        res.writeHead(upstreamRes.statusCode || 502, filterResponseHeaders(upstreamRes.headers));
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", (error) => {
      log(`[admitrun-mock] MITM ${method} ${pathname} -> 502 (proxy error: ${error?.message || error})`);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
    });
    req.pipe(upstreamReq);
  }

  function handleH2(stream, headers) {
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

    let session;
    try {
      session = getUpstreamSession();
    } catch (error) {
      respond502(error);
      return;
    }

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

    let upstreamReq;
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

    stream.on("data", (chunk) => upstreamReq.write(chunk));
    stream.on("end", () => upstreamReq.end());
    stream.on("error", (error) => {
      try {
        upstreamReq.close();
      } catch {
        // ignore
      }
      respond502(error);
    });
  }

  const tlsServer = http2.createSecureServer({
    key: certs.leafKey,
    cert: certs.leafCert,
    ALPNProtocols: ["h2", "http/1.1"],
    allowHTTP1: true,
  });
  tlsServer.on("stream", handleH2);
  tlsServer.on("request", handleH1);
  tlsServer.on("sessionError", (error) => {
    log(`[admitrun-mock] MITM h2 session error: ${error?.message || error}`);
  });
  tlsServer.on("clientError", (error) => {
    log(`[admitrun-mock] MITM tls client error: ${error?.message || error}`);
  });

  const proxyServer = http.createServer((req, res) => {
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
    const proxyTransport = proxyUrl?.protocol === "https:" ? https : http;
    const requestOptions = proxyMode
      ? {
          host: proxyUrl.hostname,
          port: Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80),
          path: req.url,
          method: req.method,
          headers: { ...filterHeaders(req.headers), host: target.host },
        }
      : {
          host: target.hostname,
          port: target.port || 80,
          path: `${target.pathname}${target.search}`,
          method: req.method,
          headers: { ...filterHeaders(req.headers), host: target.host },
        };
    const upstreamReq = proxyTransport.request(
      requestOptions,
      (upstreamRes) => {
        const mode = proxyMode ? "upstream" : "direct";
        log(`[admitrun-mock] PROXY ${req.method} ${pathname} -> ${upstreamRes.statusCode} (${mode})`);
        res.writeHead(upstreamRes.statusCode || 502, filterResponseHeaders(upstreamRes.headers));
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", (error) => {
      const mode = proxyMode ? "upstream" : "direct";
      log(`[admitrun-mock] PROXY ${req.method} ${pathname} -> 502 (${mode} error: ${error?.message || error})`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream_unreachable" }));
    });
    req.pipe(upstreamReq);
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
      const authority = target.host.includes(":") && !target.host.startsWith("[")
        ? `[${target.host}]:${target.port}`
        : `${target.host}:${target.port}`;
      const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
      let proxySocket;
      let settled = false;
      const fail = (error) => {
        if (!settled) {
          settled = true;
          log(`[admitrun-mock] CONNECT ${host}:${target.port} -> 502 (upstream tunnel error: ${error?.message || error})`);
          if (!clientSocket.destroyed) {
            try {
              clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            } catch {
              // ignore
            }
          }
          clientSocket.destroy();
        }
        try {
          proxySocket?.destroy();
        } catch {
          // ignore
        }
      };
      let responseBuf = Buffer.alloc(0);
      const onData = (chunk) => {
        if (settled) return;
        responseBuf = Buffer.concat([responseBuf, chunk]);
        const idx = responseBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headText = responseBuf.subarray(0, idx).toString("latin1");
        const rest = responseBuf.subarray(idx + 4);
        const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(headText.split("\r\n")[0] || "");
        proxySocket.off("data", onData);
        if (!match || match[1] !== "200") {
          settled = true;
          log(`[admitrun-mock] CONNECT ${host}:${target.port} -> 502 (upstream proxy refused)`);
          if (!clientSocket.destroyed) {
            try {
              clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            } catch {
              // ignore
            }
          }
          clientSocket.destroy();
          proxySocket.destroy();
          return;
        }
        settled = true;
        log(`[admitrun-mock] CONNECT ${host}:${target.port} -> tunnel (upstream)`);
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest.length) clientSocket.write(rest);
        if (head?.length) proxySocket.write(head);
        clientSocket.pipe(proxySocket);
        proxySocket.pipe(clientSocket);
      };
      const connectProxy = () => {
        if (proxyUrl.protocol === "https:") {
          proxySocket = tls.connect(
            { host: proxyUrl.hostname, port: proxyPort, servername: proxyUrl.hostname },
            () => proxySocket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`),
          );
        } else {
          proxySocket = net.connect({ host: proxyUrl.hostname, port: proxyPort }, () => {
            proxySocket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
          });
        }
        proxySocket.on("data", onData);
        proxySocket.on("error", fail);
      };
      clientSocket.on("error", () => {
        try {
          proxySocket?.destroy();
        } catch {
          // ignore
        }
      });
      connectProxy();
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

  const stop = () => {
    if (stopped) return;
    stopped = true;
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
  };

  return new Promise((resolve, reject) => {
    tlsServer.once("error", reject);
    tlsServer.listen(0, "127.0.0.1", () => {
      tlsPort = tlsServer.address().port;
      let attempt = 0;
      const listenProxy = () => {
        const onError = (error) => {
          const busy = error?.code === "EADDRINUSE" || /in use|address already/i.test(error?.message || "");
          if (busy && attempt < 20 && proxyPort !== 0) {
            attempt += 1;
            log(`[admitrun-mock] proxy port ${proxyPort} busy, retrying (${attempt}/20)`);
            setTimeout(() => {
              proxyServer.removeListener("error", onError);
              listenProxy();
            }, 250);
            return;
          }
          reject(error);
        };
        proxyServer.once("error", onError);
        proxyServer.listen(proxyPort, "127.0.0.1", () => {
          proxyServer.removeListener("error", onError);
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
