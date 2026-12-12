// Test servers sign their replies like the real server (signServerProof), since the app trusts only replies signed
// with the key in its data folder (isServerProofValid in @cloudroom/config/caller-proof):
// HMAC-SHA256 of "<challenge> <local address> <local port>", base64url.
const { createHmac, randomBytes } = require("node:crypto");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

function createServerProofSigner(dataDir) {
  const proofDir = join(dataDir, "caller-proofs");
  const key = randomBytes(32);
  mkdirSync(proofDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(proofDir, "server-key"), key.toString("hex"), {
    mode: 0o600,
  });
  return (request, response) => {
    const challenge = request.headers["x-cloudroom-server-challenge"];
    if (typeof challenge !== "string") return;
    const address = request.socket.localAddress.replace(/^::ffff:/u, "");
    response.setHeader(
      "x-cloudroom-server-proof",
      createHmac("sha256", key)
        .update(`${challenge} ${address} ${request.socket.localPort}`)
        .digest("base64url"),
    );
  };
}

module.exports = { createServerProofSigner };
