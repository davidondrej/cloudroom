// Kept in src/ (same directory as start-server.ts) so the externalized
// `./pi-ai-runtime.js` dynamic import resolves identically in dev/test and dist/.
export function loadPiAiRuntime() {
  return import("./pi-ai-runtime.js");
}
