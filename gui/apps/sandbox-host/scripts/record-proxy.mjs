#!/usr/bin/env node
// Records the desktop app's calls to the hosted Cloudroom website (P0a in
// thoughts/qrspi/2026-12-06-docker-sandbox-backend/structure.md).
// Listens on loopback, forwards every request to the upstream website, and appends one
// redacted JSON line per exchange to the output file. Secrets are redacted before writing.
//
// Usage: node record-proxy.mjs [--port 8787] [--upstream https://www.cloudroom.dev] [--out ~/cloudroom-recordings/desktop.jsonl]
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce(
      (pairs, value, index, all) =>
        index % 2 === 0
          ? [...pairs, [value.replace(/^--/, ""), all[index + 1]]]
          : pairs,
      [],
    ),
);
const port = Number(args.port ?? 8787);
const upstream = new URL(args.upstream ?? "https://www.cloudroom.dev");
const out = resolve(
  (args.out ?? "~/cloudroom-recordings/desktop.jsonl").replace(/^~/, homedir()),
);
const MAX_LOGGED = 256 * 1024;

mkdirSync(dirname(out), { recursive: true, mode: 0o700 });

const SECRET_KEY =
  /token|secret|password|verifier|credential|cookie|authorization|^code$|^value$|^key$|api_?key|grant/i;
const LONG_HEX = /\b[a-f0-9]{32,}\b/gi;
const BEARERISH = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]+/g;

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        SECRET_KEY.test(key) && inner !== null && typeof inner !== "boolean"
          ? "<redacted>"
          : redact(inner),
      ]),
    );
  }
  if (typeof value === "string")
    return value.replace(BEARERISH, "$1 <redacted>").replace(LONG_HEX, "<hex>");
  return value;
}

function parseBody(buffer, contentType) {
  if (!buffer.length) return null;
  if (buffer.length > MAX_LOGGED) return `<${buffer.length} bytes, not logged>`;
  const text = buffer.toString("utf8");
  if (/json/i.test(contentType ?? "") || /^[[{]/.test(text.trim())) {
    try {
      return redact(JSON.parse(text));
    } catch {
      /* fall through */
    }
  }
  if (/^(text|application\/x-www-form-urlencoded)/i.test(contentType ?? ""))
    return redact(text);
  return `<${buffer.length} bytes ${contentType ?? "unknown"}>`;
}

function headersFor(headers) {
  return redact(
    Object.fromEntries(
      Object.entries(headers).filter(
        ([key]) => !/^(host|connection)$/i.test(key),
      ),
    ),
  );
}

createServer((incoming, outgoing) => {
  const started = Date.now();
  const chunks = [];
  incoming.on("data", (chunk) => chunks.push(chunk));
  incoming.on("end", () => {
    const body = Buffer.concat(chunks);
    const headers = {
      ...incoming.headers,
      host: upstream.host,
      "accept-encoding": "identity",
    };
    delete headers.connection;
    const forward = httpsRequest(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || 443,
        method: incoming.method,
        path: incoming.url,
        headers,
      },
      (reply) => {
        const replyChunks = [];
        outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.on("data", (chunk) => {
          replyChunks.push(chunk);
          outgoing.write(chunk);
        });
        reply.on("end", () => {
          outgoing.end();
          const replyBody = Buffer.concat(replyChunks);
          appendFileSync(
            out,
            JSON.stringify({
              at: new Date(started).toISOString(),
              ms: Date.now() - started,
              method: incoming.method,
              path: incoming.url?.replace(
                /([?&](code|state|challenge|token)=)[^&]*/gi,
                "$1<redacted>",
              ),
              request: {
                headers: headersFor(incoming.headers),
                body: parseBody(body, incoming.headers["content-type"]),
              },
              response: {
                status: reply.statusCode,
                headers: headersFor(reply.headers),
                body: parseBody(replyBody, reply.headers["content-type"]),
              },
            }) + "\n",
            { mode: 0o600 },
          );
        });
      },
    );
    forward.on("error", (error) => {
      appendFileSync(
        out,
        JSON.stringify({
          at: new Date(started).toISOString(),
          method: incoming.method,
          path: incoming.url,
          error: String(error),
        }) + "\n",
        { mode: 0o600 },
      );
      if (!outgoing.headersSent)
        outgoing.writeHead(502, { "content-type": "application/json" });
      outgoing.end(
        JSON.stringify({
          error: "record-proxy could not reach the upstream website",
        }),
      );
    });
    forward.end(body);
  });
}).listen(port, "127.0.0.1", () => {
  console.log(
    `record-proxy: http://127.0.0.1:${port} -> ${upstream.origin}, writing ${out}`,
  );
});
