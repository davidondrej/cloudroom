import { createHash } from "node:crypto";

export function sha256Hex(payload: Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(payload);
  return hash.digest("hex");
}
