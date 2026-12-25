import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CA_DIR = path.join(os.homedir(), ".config", "magpie", "admitrun-mock");
export const DEFAULT_API_HOST = "api2.cursor.sh";

function opensslCandidates() {
  const env = process.env.OPENSSL_BIN;
  return [...(env ? [env] : []), "openssl", "/usr/bin/openssl"];
}

function runOpenSSL(args, { input } = {}) {
  let lastError;
  for (const bin of opensslCandidates()) {
    try {
      execFileSync(bin, args, {
        input,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 15000,
      });
      return;
    } catch (error) {
      lastError = error;
      if (error?.code === "ENOENT") continue;
      const stderr = error?.stderr?.toString?.().trim();
      throw new Error(`openssl failed (${bin} ${args.join(" ")}): ${stderr || error.message}`);
    }
  }
  throw new Error(`openssl not found: ${lastError?.message || "unknown error"}`);
}

function writeConfig(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
}

function caConfig() {
  return [
    "[req]",
    "distinguished_name = dn",
    "x509_extensions = v3_ca",
    "prompt = no",
    "[dn]",
    "CN = Magpie AdmitRun Mock CA",
    "O = Magpie AdmitRun Mock",
    "[v3_ca]",
    "basicConstraints = critical,CA:TRUE",
    "keyUsage = critical,keyCertSign,cRLSign",
    "subjectKeyIdentifier = hash",
    "",
  ].join("\n");
}

function leafConfig(apiHost) {
  return [
    "[req]",
    "distinguished_name = dn",
    "prompt = no",
    "[dn]",
    `CN = ${apiHost}`,
    "[v3_leaf]",
    "basicConstraints = CA:FALSE",
    "keyUsage = digitalSignature, keyEncipherment",
    "extendedKeyUsage = serverAuth",
    `subjectAltName = DNS:${apiHost}`,
    "",
  ].join("\n");
}

export function certificatePaths({ caDir = DEFAULT_CA_DIR, apiHost = DEFAULT_API_HOST } = {}) {
  const dir = path.resolve(caDir.replace(/^~(?=$|\/)/, os.homedir()));
  const safeHost = apiHost.replace(/[^A-Za-z0-9.-]/g, "_");
  return {
    dir,
    caKeyPath: path.join(dir, "ca.key"),
    caCertPath: path.join(dir, "ca.crt"),
    leafKeyPath: path.join(dir, `${safeHost}.key`),
    leafCertPath: path.join(dir, `${safeHost}.crt`),
    caConfigPath: path.join(dir, "ca.cnf"),
    leafConfigPath: path.join(dir, `${safeHost}.cnf`),
  };
}

export function ensureCertificates({ caDir = DEFAULT_CA_DIR, apiHost = DEFAULT_API_HOST, force = false, log = () => {} } = {}) {
  const paths = certificatePaths({ caDir, apiHost });
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(paths.dir, 0o700);
  } catch {
    // Best effort.
  }

  const haveAll = [paths.caKeyPath, paths.caCertPath, paths.leafKeyPath, paths.leafCertPath]
    .every((file) => fs.existsSync(file));

  if (!haveAll || force) {
    log(`[admitrun-mock] generating CA and leaf certificate in ${paths.dir}`);
    writeConfig(paths.caConfigPath, caConfig());
    writeConfig(paths.leafConfigPath, leafConfig(apiHost));

    runOpenSSL(["genrsa", "-out", paths.caKeyPath, "2048"]);
    runOpenSSL([
      "req", "-x509", "-new", "-key", paths.caKeyPath,
      "-sha256", "-days", "730",
      "-config", paths.caConfigPath,
      "-out", paths.caCertPath,
    ]);

    runOpenSSL(["genrsa", "-out", paths.leafKeyPath, "2048"]);
    const csrPath = path.join(paths.dir, `${apiHost}.csr`);
    runOpenSSL([
      "req", "-new", "-key", paths.leafKeyPath,
      "-config", paths.leafConfigPath,
      "-out", csrPath,
    ]);
    runOpenSSL([
      "x509", "-req", "-in", csrPath,
      "-CA", paths.caCertPath, "-CAkey", paths.caKeyPath, "-CAcreateserial",
      "-out", paths.leafCertPath, "-days", "365", "-sha256",
      "-extfile", paths.leafConfigPath, "-extensions", "v3_leaf",
    ]);
    fs.rmSync(csrPath, { force: true });
    fs.rmSync(`${paths.caCertPath}.srl`, { force: true });
  }

  for (const key of [paths.caKeyPath, paths.leafKeyPath]) {
    try {
      fs.chmodSync(key, 0o600);
    } catch {
      // Best effort.
    }
  }
  for (const cert of [paths.caCertPath, paths.leafCertPath]) {
    try {
      fs.chmodSync(cert, 0o644);
    } catch {
      // Best effort.
    }
  }

  return {
    ...paths,
    caCert: fs.readFileSync(paths.caCertPath, "utf8"),
    leafCert: fs.readFileSync(paths.leafCertPath, "utf8"),
    leafKey: fs.readFileSync(paths.leafKeyPath, "utf8"),
  };
}
