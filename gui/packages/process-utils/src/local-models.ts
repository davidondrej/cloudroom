import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { BlockList, connect, isIP } from "node:net";
import { homedir, networkInterfaces, totalmem } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { findCliExecutable, sanitizeInheritedChildProcessEnv } from "./index.js";
import { readProcessIdentity } from "./process-info.js";
import { hermesHome } from "./windows.js";

const execFileAsync = promisify(execFile);

/** Strips Cloudroom thread/server tags so local inference engines never inherit a thread's identity. */
function localEngineEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...sanitizeInheritedChildProcessEnv({ env: process.env }),
    ...extra,
  };
}

export type LocalEngineId = "ollama" | "lmstudio" | "llamacpp" | "vllm" | "mlx";
export type DownloadableLocalEngineId = "ollama" | "lmstudio" | "llamacpp";

export interface LocalEngineStatus {
  id: LocalEngineId;
  name: string;
  baseUrl: string;
  running: boolean;
  installed: boolean;
  modelCount: number;
}

export interface DetectedLocalModel {
  id: string;
  name: string;
  engine: LocalEngineId;
  baseUrl: string;
  apiKey: string;
  contextWindow: number;
  /** contextWindow is fixed when the server starts (llama.cpp -c, vLLM --max-model-len), not a guess or the trained size. */
  runtimeContext?: boolean;
  maxTokens: number;
  reasoning: boolean;
  vision: boolean;
  tools: boolean;
}

export interface StarterLocalModel {
  id: string;
  displayName: string;
  description: string;
  minRamGb: number;
  sizeGb: number;
  contextWindow: number;
  reasoning?: boolean;
  vision?: boolean;
  uncensored?: boolean;
  ollamaTag: string;
  /** Oldest Ollama that can load this model; older installs use the built-in engine. */
  minOllamaVersion?: string;
  lmstudioId?: string;
  hfRepo: string;
  ggufFile: string;
  /** Hugging Face commit the model's files are pinned to. */
  revision: string;
  /** SHA-256 of `ggufFile` at `revision` (its Git LFS oid). */
  sha256: string;
  /**
   * SHA-256 of every other blob Hugging Face serves to Ollama for `ollamaTag` at `revision`: its
   * template, vision projector, params and config. Without it, Ollama downloads move to llama.cpp.
   */
  ollamaSha256?: string[];
  recommended?: boolean;
}

export interface LocalInferenceState {
  totalRamGb: number;
  engines: LocalEngineStatus[];
  models: DetectedLocalModel[];
  preferredDownloadEngine: DownloadableLocalEngineId;
}

export interface LocalModelDownloadProgress {
  stage: "starting_engine" | "downloading";
  percent: number | null;
  detail: string;
  /** Bytes of the file being downloaded, when the engine reports them. */
  bytes?: { done: number; total: number };
}

const LOCAL_PROVIDER_IDS = new Set([
  "ollama",
  "custom:ollama",
  "lmstudio",
  "custom:lmstudio",
  "lm-studio",
  "llamacpp",
  "custom:llamacpp",
  "llama.cpp",
  "vllm",
  "custom:vllm",
  "mlx",
  "custom:mlx",
  "localai",
  "local",
]);

const STARTER_CATALOG_URL = "https://www.cloudroom.dev/local-models.json";
const STARTER_CATALOG_CACHE_MS = 10 * 60_000;
const LLAMACPP_PORT = 9931;
const MANAGED_LLAMACPP_CTX = 32768;
const LOCAL_CTX_LADDER = [32768, 16384, 8192] as const;

/** RAM-scaled default context window for Cloudroom's managed llama-server. */
export function managedLlamaContextWindow(
  ramGb = Math.max(4, Math.round(totalmem() / 1024 ** 3)),
): number {
  if (ramGb <= 12) return 8192;
  if (ramGb <= 24) return 16384;
  return MANAGED_LLAMACPP_CTX;
}

function managedLlamaCtxFile(): string {
  return join(localModelsRoot(), "llama-server.ctx-size");
}

function effectiveManagedLlamaCtx(): number {
  const base = managedLlamaContextWindow();
  try {
    const saved = Number.parseInt(readFileSync(managedLlamaCtxFile(), "utf8").trim(), 10);
    if (Number.isSafeInteger(saved) && saved >= 2048 && saved < base) return saved;
  } catch {}
  return base;
}

/**
 * The smaller window and reply cap a failed load stepped our llama.cpp server down
 * to (#4372). Every start and restart uses that saved cap, so it holds whether or
 * not a server runs now, and a stale pid file changes nothing. Null for any other
 * endpoint or with no saved cap. Reads one file, never probes.
 */
export function managedLlamaWindowCap(
  baseUrl: string,
): { contextWindow: number; maxTokens: number } | null {
  if (baseUrl !== `http://127.0.0.1:${LLAMACPP_PORT}/v1`) return null;
  const ctx = effectiveManagedLlamaCtx();
  if (ctx >= managedLlamaContextWindow()) return null;
  return { contextWindow: ctx, maxTokens: localModelMaxTokens(ctx) };
}

async function saveManagedLlamaCtxCap(ctx: number): Promise<void> {
  await mkdir(localModelsRoot(), { recursive: true }).catch(() => {});
  await writeFile(managedLlamaCtxFile(), `${ctx}\n`).catch(() => {});
}

function nextSmallerContext(current: number): number | null {
  return LOCAL_CTX_LADDER.find((step) => step < current) ?? null;
}

function isShrinkableLoadError(error: unknown): boolean {
  if (!(error instanceof LocalModelLoadError) || error.definitive) return false;
  return /not enough memory|could not load|disconnected while loading/iu.test(error.message);
}
const LLAMACPP_RELEASE = "b13019";
const HERMES_LOCAL_START = "# cloudroom-local-start";
const HERMES_LOCAL_END = "# cloudroom-local-end";
// Hermes refuses a smaller window (MINIMUM_CONTEXT_LENGTH in its agent/model_metadata.py).
const HERMES_MIN_CONTEXT = 64_000;

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/u;
const SAFE_GGUF_RE = /^[A-Za-z0-9._-]+\.gguf$/iu;
const SAFE_HF_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const SAFE_OLLAMA_TAG_RE = /^[A-Za-z0-9._:/-]+$/u;
const GIT_COMMIT_RE = /^[0-9a-f]{40}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const REASONING_NAME_RE = /r1|qwq|qwen[34]|gemma-?4|think|reasoning/iu;

const LLAMACPP_ASSETS: Readonly<Record<string, { file: string; sha256: string }>> = {
  "darwin-arm64": {
    file: `llama-${LLAMACPP_RELEASE}-bin-macos-arm64.tar.gz`,
    sha256: "0e976435f32abaf81d92b5ca9854aa99e00c07f0309f127bc5334360bb5ce7b7",
  },
  "darwin-x64": {
    file: `llama-${LLAMACPP_RELEASE}-bin-macos-x64.tar.gz`,
    sha256: "d57884ca04aaefe1e4bea7afc60bb650ca7f5ab659ee488ef079f3bb5fcddddb",
  },
  "linux-arm64": {
    file: `llama-${LLAMACPP_RELEASE}-bin-ubuntu-arm64.tar.gz`,
    sha256: "51a22f12517650b32455a0a5bdb32caa1eb105a3d2f6349cb0096463133b0547",
  },
  "linux-x64": {
    file: `llama-${LLAMACPP_RELEASE}-bin-ubuntu-x64.tar.gz`,
    sha256: "f9f088c9ec75e5a6efbd601edaabba8007d047ceba416d02200c9d02c5812c16",
  },
  "win32-x64-vulkan": {
    file: `llama-${LLAMACPP_RELEASE}-bin-win-vulkan-x64.zip`,
    sha256: "3acafdd9467e7f0e5bac41274ea1da85245a3e5535c728d406988f75d3f2daef",
  },
  "win32-x64-cpu": {
    file: `llama-${LLAMACPP_RELEASE}-bin-win-cpu-x64.zip`,
    sha256: "f28f04c9b7f127ac0ab0c2cb2cc0fc602fc8bd395a3876192c81bacc98fbc6f4",
  },
};

export const FALLBACK_STARTER_LOCAL_MODELS: readonly StarterLocalModel[] = [
  {
    id: "gemma4-e4b-uncensored",
    displayName: "Gemma 4 E4B Uncensored",
    description: "Small uncensored model for any laptop (8 GB+ RAM)",
    minRamGb: 8,
    sizeGb: 5.3,
    contextWindow: 32768,
    reasoning: true,
    uncensored: true,
    ollamaTag: "hf.co/HauhauCS/Gemma-4-E4B-Uncensored-HauhauCS-Aggressive:Q4_K_M",
    hfRepo: "HauhauCS/Gemma-4-E4B-Uncensored-HauhauCS-Aggressive",
    ggufFile: "Gemma-4-E4B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf",
    revision: "45b6a334b4bcd1d7f37179df58b3b1d66a184e5d",
    sha256: "d0027dd3a9128d9323e9f282c8bf010a8526c46477584535991dc1a869b56e96",
    ollamaSha256: [
      "f56e8459650d8354cf701fa5b0ddaea9a7986a271d7f55677152d1355ab5afb6",
      "debad39ab9c1152ab67695a674fb35e8375b2320c57bfd5075835d3ccb16c7db",
      "f5107f3ab6b0815958755af9391fb4149e62d2cd3535f3a4ecbd3c3938d47d3e",
      "5a575b378acd5e79ab6465508972f3736b783717f11035e4577c5dad2b804a56",
    ],
  },
  {
    id: "gemma4-12b-uncensored",
    displayName: "Gemma 4 12B Uncensored",
    description: "Balanced uncensored model for agents (16 GB+ RAM)",
    minRamGb: 16,
    sizeGb: 7.4,
    contextWindow: 32768,
    reasoning: true,
    uncensored: true,
    ollamaTag: "hf.co/HauhauCS/Gemma4-12B-QAT-Uncensored-HauhauCS-Balanced:Q4_K_M",
    hfRepo: "HauhauCS/Gemma4-12B-QAT-Uncensored-HauhauCS-Balanced",
    ggufFile: "Gemma4-12B-QAT-Uncensored-HauhauCS-Balanced-Q4_K_M.gguf",
    revision: "ae8045ac2bd216293ca49a3065da2c942dde4b68",
    sha256: "59656d7494d6376ca97e9e20b64ea2e16cd97f12ec6d47bfccba91cb785b5134",
    ollamaSha256: [
      "f56e8459650d8354cf701fa5b0ddaea9a7986a271d7f55677152d1355ab5afb6",
      "b59e815479b7e5f0665bd29e6784c104a368092bcbc63120148c606f9276ab8e",
      "f5107f3ab6b0815958755af9391fb4149e62d2cd3535f3a4ecbd3c3938d47d3e",
      "ba52701dd96d2f29193d1700d2298d28b7e6c73335baa9a7b23725adc8aea4dc",
    ],
  },
  {
    id: "qwen3.8-27b-abliterated-3bit",
    displayName: "Qwen3.8 27B Abliterated 3-bit",
    description: "The 27B model in a smaller 3-bit file (24 GB+ RAM)",
    minRamGb: 24,
    sizeGb: 13.5,
    contextWindow: 32768,
    reasoning: true,
    uncensored: true,
    ollamaTag: "hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Huihui-Qwen3.8-27B-abliterated-Q3_K.gguf",
    hfRepo: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF",
    ggufFile: "Huihui-Qwen3.8-27B-abliterated-Q3_K.gguf",
    revision: "c4b90228246aef7ecc6cb2be9d80575a911a0f3a",
    sha256: "a82fe31ff8716377d1dd2f47e1dc1847b96566ddcfa9a3c394a1b6ecf7adc75c",
    ollamaSha256: [
      "c9a09064683620bea3d3bfed5d4462e1a97a7d2fff7e5045d6862a0a85eeb5b5",
      "f6fa70a05d026ca4b1bcbb054fe49e4218cea86dcc18b5c57a332ea37356f9ce",
    ],
  },
  {
    id: "qwen3.8-27b-abliterated",
    displayName: "Qwen3.8 27B Abliterated",
    description: "Strong uncensored model for coding & agents (32 GB+ RAM)",
    minRamGb: 28,
    sizeGb: 16.6,
    contextWindow: 32768,
    reasoning: true,
    uncensored: true,
    ollamaTag: "hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Q4_K_M",
    hfRepo: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF",
    ggufFile: "Huihui-Qwen3.8-27B-abliterated-UD-DW-Q4_K_M.gguf",
    revision: "c4b90228246aef7ecc6cb2be9d80575a911a0f3a",
    sha256: "0c7cfe3060493485bb9a6a51195897b0c1d347a49929206adb9a52170183ea03",
    ollamaSha256: [
      "c9a09064683620bea3d3bfed5d4462e1a97a7d2fff7e5045d6862a0a85eeb5b5",
      "50153b5377306fecc42afb3a03bb46766142d095d43cbe8ad54606be92fd8255",
    ],
  },
  {
    id: "qwen4-35b-a3b-uncensored",
    displayName: "Qwen4 35B-A3B Uncensored",
    description: "Newest Qwen, fast uncensored MoE (64 GB+ RAM)",
    minRamGb: 56,
    sizeGb: 36.0,
    contextWindow: 65536,
    reasoning: true,
    uncensored: true,
    ollamaTag: "hf.co/OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF:Q4_K_M",
    minOllamaVersion: "0.40.21",
    hfRepo: "OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF",
    ggufFile: "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf",
    revision: "81a0b3d826fcfb27cdc3a04ee91df94218a451d7",
    sha256: "15de1f950864ffa55ab2dcfe1da06addb69cff87e83538afed2165024d329e05",
    ollamaSha256: [
      "d7d5c16b6b6cd77e43041ece7adcce670e9c34df54d20ab2aa408088f332a474",
      "b655d0bee61dd8c7832840d775fc184bf264d606412f1bf19967b5fd2416fead",
      "5fcd38a2a742528dc7498c42f524201cb8c77da4b96a86596234214b85a24a04",
      "f898712b88d6caea818b6c7883f02325c742942f727770c8faa47f465f2d9b99",
    ],
  },
];

export function isLocalProviderId(providerId: string | null | undefined): boolean {
  if (!providerId) return false;
  const normalized = providerId.trim().toLowerCase();
  if (LOCAL_PROVIDER_IDS.has(normalized)) return true;
  const head = normalized.split(/[:/]/u)[0] ?? "";
  return LOCAL_PROVIDER_IDS.has(head);
}

const LOCAL_NETWORKS = [
  ["0.0.0.0", 32],
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const;

const LOCAL_BLOCK_LIST = new BlockList();
for (const [address, prefix] of LOCAL_NETWORKS) {
  LOCAL_BLOCK_LIST.addSubnet(
    address,
    prefix,
    address.includes(":") ? "ipv6" : "ipv4",
  );
}

export function isLocalBaseUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("{") || trimmed.startsWith("$")) return false;
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
    const host = parsed.hostname.replace(/^\[|\]$|\.$/gu, "").toLowerCase();
    if (
      host === "localhost" ||
      host === "host.docker.internal" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local")
    ) {
      return true;
    }
    const family = isIP(host);
    if (family === 4) return LOCAL_BLOCK_LIST.check(host, "ipv4");
    // BlockList also matches IPv4-mapped IPv6 addresses against IPv4 subnets.
    return family === 6 && LOCAL_BLOCK_LIST.check(host, "ipv6");
  } catch {
    return false;
  }
}

function extractBaseUrl(rec: Record<string, unknown>): string | undefined {
  if (typeof rec["baseUrl"] === "string") return rec["baseUrl"];
  if (typeof rec["baseURL"] === "string") return rec["baseURL"];
  return undefined;
}

/** Reads Pi's `models.json` and checks whether `(provider, modelId)` targets localhost or a private LAN, honoring per-model `baseUrl` overrides. */
export function createPiLocalModelChecker(
  modelsJsonPath: string,
): (provider: string, modelId: string, modelBaseUrl?: string) => boolean {
  const providerUrls = new Map<string, string | undefined>();
  const modelUrls = new Map<string, string>();
  try {
    const stats = statSync(modelsJsonPath);
    if (stats.isFile() && stats.size <= 4 * 1024 * 1024) {
      const raw = JSON.parse(readFileSync(modelsJsonPath, "utf8")) as {
        providers?: unknown;
      };
      const providers = raw?.providers;
      if (providers && typeof providers === "object" && !Array.isArray(providers)) {
        for (const [name, entry] of Object.entries(providers as Record<string, unknown>)) {
          if (name === "uncensored" || name === "cloudroom") continue;
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const rec = entry as Record<string, unknown>;
          providerUrls.set(name, extractBaseUrl(rec));
          const models = rec["models"];
          if (Array.isArray(models)) {
            for (const item of models) {
              if (!item || typeof item !== "object" || Array.isArray(item)) continue;
              const m = item as Record<string, unknown>;
              const url = extractBaseUrl(m);
              if (typeof m["id"] === "string" && url !== undefined) {
                modelUrls.set(`${name}\0${m["id"]}`, url);
              }
            }
          } else if (models && typeof models === "object") {
            for (const [id, item] of Object.entries(models as Record<string, unknown>)) {
              if (!item || typeof item !== "object" || Array.isArray(item)) continue;
              const url = extractBaseUrl(item as Record<string, unknown>);
              if (url !== undefined) modelUrls.set(`${name}\0${id}`, url);
            }
          }
        }
      }
    }
  } catch {
    // Missing or unreadable models.json: no custom local models detected.
  }
  return (provider: string, modelId: string, modelBaseUrl?: string): boolean => {
    if (provider === "uncensored" || provider === "cloudroom") return false;
    const effectiveUrl =
      modelBaseUrl ??
      modelUrls.get(`${provider}\0${modelId}`) ??
      providerUrls.get(provider);
    return isLocalBaseUrl(effectiveUrl);
  };
}

function isEmbeddingModelName(id: string): boolean {
  return /(?:^|[-_/:])(embed|embedding|bge|e5|rerank|minilm|mxbai-embed|nomic-embed|snowflake-arctic-embed)/iu.test(
    id,
  );
}

function cleanDisplayName(id: string): string {
  const trimmed = id
    .replace(/\.gguf$/iu, "")
    .replace(/^hf\.co\/[^/]+\//iu, "");
  return trimmed.split("/").pop() || trimmed;
}

function normalizeLocalModelKey(value: string): string {
  return value.toLowerCase().replace(/[\s_]+/gu, "-");
}

function matchesStarterModel(
  starter: StarterLocalModel,
  candidates: readonly string[],
  mode: "any" | "exact" | "loose" = "any",
): boolean {
  const tag = normalizeLocalModelKey(starter.ollamaTag);
  const file = normalizeLocalModelKey(starter.ggufFile.replace(/\.gguf$/iu, ""));
  const repo = normalizeLocalModelKey(
    (starter.hfRepo.split("/")[1] ?? "").replace(/-gguf$/iu, ""),
  );
  const lmstudioId = starter.lmstudioId ? normalizeLocalModelKey(starter.lmstudioId) : "";
  return candidates.some(
    (candidate) =>
      (mode !== "loose" && (candidate === tag || candidate.includes(file))) ||
      (mode !== "exact" &&
        ((repo !== "" && candidate.includes(repo)) ||
          (lmstudioId !== "" && candidate.includes(lmstudioId)))),
  );
}

/** Matches a detected engine model id/name back to a starter catalog display name. */
export function resolveStarterLocalModelDisplayName(
  id: string,
  fallbackName?: string,
  starters: readonly StarterLocalModel[] = cachedCatalog?.models ?? FALLBACK_STARTER_LOCAL_MODELS,
): string | undefined {
  const candidates = [id, fallbackName]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map(normalizeLocalModelKey);
  if (candidates.length === 0) return undefined;
  // Exact tag or file first: two starters can share one repo (the 27B in 4-bit and 3-bit).
  for (const mode of ["exact", "loose"] as const) {
    for (const starter of starters) {
      if (matchesStarterModel(starter, candidates, mode)) return starter.displayName;
    }
  }
  return undefined;
}

export function resolveLocalModelDisplayName(
  id: string,
  fallbackName?: string,
  starters?: readonly StarterLocalModel[],
): string {
  const starterName = resolveStarterLocalModelDisplayName(id, fallbackName, starters);
  if (starterName) return starterName;
  const trimmedFallback = fallbackName?.trim();
  if (trimmedFallback) return trimmedFallback;
  return cleanDisplayName(id);
}

/**
 * LM Studio gives every quantization of a model one display_name. Models that share a name
 * within an engine get their id's `@4bit` suffix, or their id when that is not enough.
 */
function withDistinctLocalModelNames(
  models: readonly DetectedLocalModel[],
): DetectedLocalModel[] {
  const sharedNames = (names: readonly string[]) => {
    const counts = new Map<string, number>();
    names.forEach((name, i) => {
      const key = `${models[i]!.engine}\n${name}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    });
    return (i: number) =>
      (counts.get(`${models[i]!.engine}\n${names[i]}`) ?? 0) > 1;
  };
  const shared = sharedNames(models.map((m) => m.name));
  const tagged = models.map((m, i) => {
    const at = m.id.lastIndexOf("@");
    if (!shared(i)) return m.name;
    return at > 0 ? `${m.name} ${m.id.slice(at)}` : `${m.name} (${m.id})`;
  });
  const stillShared = sharedNames(tagged);
  return models.map((m, i) => {
    if (!shared(i)) return m;
    return { ...m, name: stillShared(i) ? `${m.name} (${m.id})` : tagged[i]! };
  });
}

function findOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const rawPath = env.PATH ?? env.Path ?? "";
  const extraDirs =
    process.platform === "darwin"
      ? ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin")]
      : process.platform === "linux"
        ? ["/usr/local/bin", join(homedir(), ".local/bin")]
        : [];
  const dirs = [...rawPath.split(delimiter), ...extraDirs];
  if (process.platform === "win32" && command === "ollama") {
    const local = env.LOCALAPPDATA?.trim();
    const programs = env.ProgramFiles?.trim();
    if (local && isAbsolute(local)) dirs.push(join(local, "Programs", "Ollama"));
    if (programs && isAbsolute(programs)) dirs.push(join(programs, "Ollama"));
  }
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const dir of dirs) {
    const cleaned = dir.trim().replace(/^"(.*)"$/u, "$1");
    if (!cleaned) continue;
    for (const ext of exts) {
      const candidate = join(cleaned, `${command}${ext}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

export interface LmStudioRuntimeSupport {
  gguf: boolean;
  mlx: boolean;
}

export class LocalModelLoadError extends Error {
  readonly definitive: boolean;
  constructor(message: string, definitive: boolean) {
    super(message);
    this.name = "LocalModelLoadError";
    this.definitive = definitive;
  }
}

const LMSTUDIO_RUNTIME_CACHE_MS = 15_000;
const UNUSABLE_LOCAL_TTL_MS = 10 * 60_000;

let lmStudioRuntimeCache: {
  lmsPath: string;
  checkedAt: number;
  support: LmStudioRuntimeSupport | null;
} | null = null;
let lmStudioRuntimeInFlight: Promise<LmStudioRuntimeSupport | null> | null = null;

interface UnusableLocalRecord {
  models: Record<string, number>;
  lmStudioFormats: Record<string, number>;
}

function findLmsBinary(): string | null {
  const onPath = findOnPath("lms");
  if (onPath) return onPath;
  const exe = process.platform === "win32" ? "lms.exe" : "lms";
  const candidate = join(homedir(), ".lmstudio", "bin", exe);
  try {
    if (statSync(candidate).isFile()) return candidate;
  } catch {}
  return null;
}

/**
 * Parses combined stdout+stderr of `lms runtime ls`.
 * `lms` prints "No runtimes found." to stderr with empty stdout, so empty/unrecognized
 * output returns null (unknown, fail-open) rather than hiding working LM Studio models.
 */
export function parseLmStudioRuntimes(output: string): LmStudioRuntimeSupport | null {
  const cleaned = stripAnsi(output).trim();
  if (!cleaned) return null;
  if (/no runtimes found/iu.test(cleaned)) {
    return { gguf: false, mlx: false };
  }
  const gguf = /llama\.cpp|gguf/iu.test(cleaned);
  const mlx = /mlx/iu.test(cleaned);
  if (!gguf && !mlx) return null;
  return { gguf, mlx };
}

async function probeLmStudioRuntimes(
  lmsPath: string | null,
  timeoutMs = 1_500,
): Promise<LmStudioRuntimeSupport | null> {
  if (!lmsPath) return null;
  if (
    lmStudioRuntimeCache &&
    lmStudioRuntimeCache.lmsPath === lmsPath &&
    Date.now() - lmStudioRuntimeCache.checkedAt < LMSTUDIO_RUNTIME_CACHE_MS
  ) {
    return lmStudioRuntimeCache.support;
  }
  if (lmStudioRuntimeInFlight) return lmStudioRuntimeInFlight;
  lmStudioRuntimeInFlight = (async () => {
    let support: LmStudioRuntimeSupport | null = null;
    try {
      const { stdout, stderr } = await execFileAsync(lmsPath, ["runtime", "ls"], {
        env: localEngineEnv(),
        timeout: Math.max(timeoutMs, 1_500),
        windowsHide: true,
      });
      support = parseLmStudioRuntimes(`${stdout}\n${stderr}`);
    } catch {
      support = null;
    }
    lmStudioRuntimeCache = { lmsPath, checkedAt: Date.now(), support };
    return support;
  })().finally(() => {
    lmStudioRuntimeInFlight = null;
  });
  return lmStudioRuntimeInFlight;
}

function unusableLocalModelsPath(): string {
  return join(localModelsRoot(), "unusable-models.json");
}

function unusableModelKey(engine: LocalEngineId, modelId: string): string {
  return `${engine}:${modelId.toLowerCase()}`;
}

function readUnusableLocalRecord(now = Date.now()): UnusableLocalRecord {
  const empty: UnusableLocalRecord = { models: {}, lmStudioFormats: {} };
  const filePath = unusableLocalModelsPath();
  if (!existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<UnusableLocalRecord>;
    const models: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed.models ?? {})) {
      if (typeof v === "number" && now - v < UNUSABLE_LOCAL_TTL_MS) models[k] = v;
    }
    const lmStudioFormats: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed.lmStudioFormats ?? {})) {
      if (typeof v === "number" && now - v < UNUSABLE_LOCAL_TTL_MS) lmStudioFormats[k] = v;
    }
    return { models, lmStudioFormats };
  } catch {
    return empty;
  }
}

async function writeUnusableLocalRecord(record: UnusableLocalRecord): Promise<void> {
  const filePath = unusableLocalModelsPath();
  try {
    await mkdir(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(record), "utf8");
    await rename(tmp, filePath);
  } catch {
    // Best-effort cache; never block local inference on a write failure.
  }
}

async function markLocalModelUnusable(
  engine: LocalEngineId,
  modelId: string,
  lmStudioMissingFormat?: string,
): Promise<void> {
  const now = Date.now();
  const record = readUnusableLocalRecord(now);
  record.models[unusableModelKey(engine, modelId)] = now;
  if (lmStudioMissingFormat) {
    record.lmStudioFormats[lmStudioMissingFormat.toLowerCase()] = now;
  }
  await writeUnusableLocalRecord(record);
}

async function clearLmStudioUnusable(): Promise<void> {
  lmStudioRuntimeCache = null;
  const record = readUnusableLocalRecord();
  let changed = Object.keys(record.lmStudioFormats).length > 0;
  record.lmStudioFormats = {};
  for (const key of Object.keys(record.models)) {
    if (key.startsWith("lmstudio:")) {
      delete record.models[key];
      changed = true;
    }
  }
  if (changed) await writeUnusableLocalRecord(record);
}

export function findDetectedStarterModel(
  starter: StarterLocalModel,
  detected: readonly DetectedLocalModel[],
): DetectedLocalModel | undefined {
  const matches = detected.filter((m) =>
    matchesStarterModel(starter, [normalizeLocalModelKey(m.id)]),
  );
  return matches.find((m) => m.engine === "llamacpp") ?? matches[0];
}

/** Resolve LM Studio's home the same way as `lms import`. */
function lmStudioHome(): string {
  let home = join(homedir(), ".lmstudio");
  try {
    home = readFileSync(join(homedir(), ".lmstudio-home-pointer"), "utf8").trim() || home;
  } catch {
    if (existsSync(join(homedir(), ".cache", "lm-studio"))) home = join(homedir(), ".cache", "lm-studio");
  }
  return home;
}

function lmStudioOrigin(): string {
  try {
    const config = join(lmStudioHome(), ".internal", "http-server-config.json");
    const { port } = JSON.parse(readFileSync(config, "utf8")) as { port?: unknown };
    if (typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535) {
      return `http://127.0.0.1:${port}`;
    }
  } catch {}
  return "http://127.0.0.1:1234";
}

function lmStudioModelsDir(): string {
  const home = lmStudioHome();
  try {
    const settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8")) as {
      downloadsFolder?: unknown;
    };
    if (typeof settings.downloadsFolder === "string" && settings.downloadsFolder.trim()) {
      return settings.downloadsFolder;
    }
  } catch {}
  return join(home, "models");
}

function lmStudioFallbacksManifestPath(): string {
  return join(localModelsRoot(), "lmstudio-fallbacks.json");
}

function readFallbackManifest(manifestPath: string): string[] {
  if (!existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
  } catch {
    return [];
  }
}

function writeFallbackManifest(manifestPath: string, names: readonly string[]): Promise<void> {
  return writeJsonRecord(manifestPath, JSON.stringify([...new Set(names)]));
}

async function writeJsonRecord(path: string, json: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, json, "utf8");
    await rename(tmp, path);
  } catch {}
}

function isHelperGgufName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (!lower.endsWith(".gguf")) return true;
  if (/(?:^|[-_.])(mmproj|imatrix|adapter|mtp|ple)(?:[-_.]|$)/iu.test(lower)) return true;
  if (/lora(?:[-_.]|$)/iu.test(lower)) return true;
  const shard = lower.match(/-(\d{5})-of-\d{5}\.gguf$/u);
  if (shard && shard[1] !== "00001") return true;
  return false;
}

interface GgufHeader {
  /** `general.type`: "model", "adapter" (LoRA), "imatrix", or null when absent. */
  type: string | null;
  /** The architecture uses per-layer embeddings, but this file does not hold them. */
  needsPle: boolean;
  /** The file holds only per-layer embeddings (a `ple-*.gguf` or a split shard). */
  pleOnly: boolean;
}

const PLE_TENSOR_PREFIX = "per_layer_token_embd";
const GGUF_SCALAR_BYTES: Readonly<Record<number, number>> = {
  0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8,
};
const GGUF_TYPE_STRING = 8;
const GGUF_TYPE_ARRAY = 9;
const GGUF_HEADER_MAX_BYTES = 128 * 1024 * 1024;
const ggufHeaderCache = new Map<string, { stamp: string; header: GgufHeader | null }>();

/** Reads a GGUF file's metadata and tensor names. Null when it is not a readable GGUF v2/v3. */
export function readGgufHeader(path: string): GgufHeader | null {
  let stamp: string;
  let size: number;
  try {
    const st = statSync(path);
    stamp = `${st.size}:${st.mtimeMs}`;
    size = st.size;
  } catch {
    return null;
  }
  const cached = ggufHeaderCache.get(path);
  if (cached?.stamp === stamp) return cached.header;
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const header = parseGgufHeader(fd, size);
    ggufHeaderCache.set(path, { stamp, header });
    return header;
  } catch {
    // Not cached: a locked or busy file may read fine on the next scan.
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function parseGgufHeader(fd: number, fileSize: number): GgufHeader | null {
  const chunk = Buffer.alloc(1 << 20);
  let chunkStart = 0;
  let chunkLen = 0;
  let pos = 0;
  const take = (n: number): number => {
    if (pos + n > Math.min(fileSize, GGUF_HEADER_MAX_BYTES) || n > chunk.length) {
      throw new Error("GGUF header out of range");
    }
    if (pos < chunkStart || pos + n > chunkStart + chunkLen) {
      chunkStart = pos;
      chunkLen = readSync(fd, chunk, 0, chunk.length, pos);
      if (chunkLen < n) throw new Error("GGUF header truncated");
    }
    const offset = pos - chunkStart;
    pos += n;
    return offset;
  };
  const u32 = () => chunk.readUInt32LE(take(4));
  const u64 = () => Number(chunk.readBigUInt64LE(take(8)));
  const skip = (n: number) => {
    pos += n;
    if (pos > Math.min(fileSize, GGUF_HEADER_MAX_BYTES)) throw new Error("GGUF header out of range");
  };
  const str = (): string => {
    const len = u64();
    if (len > 4096) {
      skip(len);
      return "";
    }
    const offset = take(len);
    return chunk.toString("utf8", offset, offset + len);
  };
  const skipValue = (type: number): void => {
    if (type === GGUF_TYPE_STRING) return skip(u64());
    if (type === GGUF_TYPE_ARRAY) {
      const itemType = u32();
      const count = u64();
      const itemBytes = GGUF_SCALAR_BYTES[itemType];
      if (itemBytes !== undefined) return skip(count * itemBytes);
      for (let i = 0; i < count; i++) skipValue(itemType);
      return;
    }
    const bytes = GGUF_SCALAR_BYTES[type];
    if (bytes === undefined) throw new Error(`Unknown GGUF value type ${type}`);
    skip(bytes);
  };

  const magic = take(4);
  if (chunk.toString("latin1", magic, magic + 4) !== "GGUF") return null;
  const version = u32();
  if (version !== 2 && version !== 3) return null;
  const tensorCount = u64();
  const kvCount = u64();
  const strings = new Map<string, string>();
  const pleWidths = new Map<string, number>();
  let splitCount = 1;
  for (let i = 0; i < kvCount; i++) {
    const key = str();
    const type = u32();
    if (type === GGUF_TYPE_STRING && key.startsWith("general.")) {
      strings.set(key, str());
    } else if (key === "split.count" && type === 2) {
      splitCount = chunk.readUInt16LE(take(2));
    } else if (key.endsWith(".embedding_length_per_layer_input") && (type === 4 || type === 5)) {
      pleWidths.set(key, chunk.readInt32LE(take(4)));
    } else {
      skipValue(type);
    }
  }
  let hasPleTensor = false;
  let onlyPleTensors = tensorCount > 0;
  for (let i = 0; i < tensorCount; i++) {
    const name = str();
    const isPle = name.startsWith(PLE_TENSOR_PREFIX);
    hasPleTensor ||= isPle;
    onlyPleTensors &&= isPle;
    skip(u32() * 8 + 4 + 8);
  }
  const type = strings.get("general.type") ?? null;
  const arch = strings.get("general.architecture");
  return {
    type,
    needsPle:
      (type === null || type === "model") &&
      splitCount <= 1 &&
      !hasPleTensor &&
      arch !== undefined &&
      (pleWidths.get(`${arch}.embedding_length_per_layer_input`) ?? 0) > 0,
    pleOnly: onlyPleTensors,
  };
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

const MMPROJ_NAME_RE = /(?:^|[-_.])mmproj(?:[-_.]|$)/iu;
const SHARD_NAME_RE = /-\d{5}-of-\d{5}\.gguf$/iu;

interface LmStudioGgufTarget {
  linkName: string;
  target: string;
  isDir: boolean;
  /** Set when the model needs a separate per-layer-embeddings file: served through a preset. */
  extras?: { ple: string; mmproj?: string };
}

function collectLmStudioGgufTargets(dir: string, depth: number, out: LmStudioGgufTarget[]): void {
  if (depth < 0 || !existsSync(dir)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return;
  }
  const allGgufs = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".gguf"))
    .map((entry) => entry.name);
  const header = (name: string) => readGgufHeader(join(dir, name));
  // LoRA adapters, imatrix and PLE-only files can't run as models, whatever their names say.
  const ggufs = allGgufs.filter((name) => {
    if (isHelperGgufName(name)) return false;
    const info = header(name);
    return info?.type !== "adapter" && info?.type !== "imatrix" && !info?.pleOnly;
  });
  const onlyModelAndMmproj = allGgufs.every(
    (name) => ggufs.includes(name) || MMPROJ_NAME_RE.test(name) || SHARD_NAME_RE.test(name),
  );
  if (ggufs.length === 1 && onlyModelAndMmproj && !header(ggufs[0]!)?.needsPle) {
    // Symlink the model directory so llama-server router pairs split shards and mmproj automatically.
    const base = dir.split(/[\\/]/u).pop() || ggufs[0]!.replace(/\.gguf$/iu, "");
    out.push({ linkName: base, target: dir, isDir: true });
    return;
  }
  if (ggufs.length >= 1) {
    // The router can't pair a separate per-layer-embeddings file, so those models need a preset.
    // With several PLE files, take the smallest: it needs the least memory.
    const ple = allGgufs
      .filter((name) => !SHARD_NAME_RE.test(name) && header(name)?.pleOnly)
      .map((name) => join(dir, name))
      .sort((a, b) => fileSize(a) - fileSize(b))[0];
    const mmprojs = allGgufs.filter((name) => MMPROJ_NAME_RE.test(name));
    for (const file of ggufs) {
      if (!header(file)?.needsPle) {
        out.push({ linkName: file, target: join(dir, file), isDir: false });
      } else if (ple) {
        out.push({
          linkName: file.replace(/\.gguf$/iu, ""),
          target: join(dir, file),
          isDir: false,
          extras: { ple, ...(mmprojs.length === 1 ? { mmproj: join(dir, mmprojs[0]!) } : {}) },
        });
      }
      // A PLE model without its PLE file can't load, so it isn't listed.
    }
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      collectLmStudioGgufTargets(join(dir, entry.name), depth - 1, out);
    }
  }
}

let fallbackSyncInFlight: Promise<boolean> | null = null;

/**
 * When LM Studio has GGUF files on disk but no usable GGUF runtime, symlinks them into
 * Cloudroom's managed llama.cpp models dir so existing local models keep showing up and
 * actually run with zero re-downloading. Only removes symlinks recorded in its own manifest.
 */
export async function syncLmStudioGgufFallbacks(
  shouldExpose: boolean,
  paths?: { sourceDir?: string; modelsDir?: string; manifestPath?: string; presetPath?: string },
): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    const sourceDir = paths?.sourceDir ?? lmStudioModelsDir();
    const modelsDir = paths?.modelsDir ?? managedLlamaModelsDir();
    const manifestPath = paths?.manifestPath ?? lmStudioFallbacksManifestPath();
    const presetPath = paths?.presetPath ?? managedLlamaPresetPath();
    const desired = new Map<string, { target: string; isDir: boolean }>();
    const presets: LmStudioGgufTarget[] = [];
    if (shouldExpose) {
      const found: LmStudioGgufTarget[] = [];
      collectLmStudioGgufTargets(sourceDir, 3, found);
      for (const item of found) {
        if (item.extras) presets.push(item);
        else if (!desired.has(item.linkName)) desired.set(item.linkName, { target: item.target, isDir: item.isDir });
      }
    }
    // The router names models without ".gguf": skip presets whose ID is already taken.
    const ids = new Set([...desired.keys()].map((name) => name.replace(/\.gguf$/iu, "")));
    const presetsChanged = await writeManagedLlamaPresets(
      presetPath,
      presets.filter((item) => !ids.has(item.linkName) && ids.add(item.linkName)),
    );
    const owned = new Set(readFallbackManifest(manifestPath));
    if (desired.size === 0 && owned.size === 0) return presetsChanged;
    let changed = false;
    let manifestChanged = false;
    try {
      if (desired.size > 0) await mkdir(modelsDir, { recursive: true });
      for (const name of [...owned]) {
        const full = join(modelsDir, name);
        const wanted = desired.get(name);
        if (wanted && existsSync(wanted.target) && existsSync(full)) continue;
        try {
          if (lstatSync(full).isSymbolicLink()) {
            unlinkSync(full);
            changed = true;
          }
        } catch {}
        owned.delete(name);
        manifestChanged = true;
      }
      for (const [linkName, { target, isDir }] of desired) {
        const full = join(modelsDir, linkName);
        if (existsSync(full)) continue;
        try {
          // Remove a dangling symlink only if we previously created it.
          if (owned.has(linkName) && lstatSync(full).isSymbolicLink()) unlinkSync(full);
        } catch {}
        try {
          symlinkSync(target, full, isDir ? (process.platform === "win32" ? "junction" : "dir") : "file");
          owned.add(linkName);
          changed = true;
          manifestChanged = true;
        } catch {
          // Ignore symlink permission errors (e.g. Windows without Developer Mode).
        }
      }
      if (manifestChanged) {
        await writeFallbackManifest(manifestPath, [...owned]);
      }
    } catch {
      return presetsChanged;
    }
    return changed || presetsChanged;
  };
  if (paths) return run();
  if (!fallbackSyncInFlight) {
    fallbackSyncInFlight = run().finally(() => {
      fallbackSyncInFlight = null;
    });
  }
  return fallbackSyncInFlight;
}

/**
 * Writes the llama-server router preset file (INI) for models that need extra GGUF files.
 * Removes it when there are none. Returns true when the file changed.
 */
async function writeManagedLlamaPresets(
  presetPath: string,
  presets: readonly LmStudioGgufTarget[],
): Promise<boolean> {
  // INI can't hold these characters in a section name or value.
  const iniSafe = (value: string) => !/[\r\n;#[\]]/u.test(value);
  const sections = presets.flatMap(({ linkName, target, extras }) => {
    const values = [target, extras?.ple, extras?.mmproj].filter((v): v is string => v !== undefined);
    if (!extras || !values.every(iniSafe) || !iniSafe(linkName)) return [];
    const lines = [`[${linkName}]`, `model = ${target}`, `ple = ${extras.ple}`];
    if (extras.mmproj) lines.push(`mmproj = ${extras.mmproj}`);
    return [lines.join("\n")];
  });
  const current = await readFile(presetPath, "utf8").catch(() => null);
  if (sections.length === 0) {
    if (current === null) return false;
    await rm(presetPath, { force: true }).catch(() => {});
    return true;
  }
  const next = `; Written by Cloudroom: LM Studio models that need extra GGUF files.\n${sections.join("\n\n")}\n`;
  if (current === next) return false;
  try {
    await mkdir(dirname(presetPath), { recursive: true });
    const tmp = `${presetPath}.${process.pid}.tmp`;
    await writeFile(tmp, next, "utf8");
    await rename(tmp, presetPath);
    return true;
  } catch {
    return false;
  }
}

async function managedPresetHash(): Promise<string> {
  const preset = await readFile(managedLlamaPresetPath(), "utf8").catch(() => null);
  return preset === null ? "" : createHash("sha256").update(preset).digest("hex");
}

/** True when our router runs with another preset file than the one on disk now. */
async function isManagedPresetStale(): Promise<boolean> {
  if (!existsSync(managedLlamaPidFile())) return false;
  const started = await readFile(managedLlamaPresetHashFile(), "utf8").catch(() => "");
  return started !== (await managedPresetHash());
}

function findExistingLmStudioGguf(ggufFile: string): string | null {
  return findFileRecursive(lmStudioModelsDir(), ggufFile, 3);
}

function localModelsRoot(): string {
  return process.env.ROOM_LOCAL_MODELS_DIR?.trim() || join(homedir(), ".cloudroom", "local-models");
}

function managedLlamaBinDir(): string {
  return join(localModelsRoot(), "bin");
}

function managedLlamaModelsDir(): string {
  return join(localModelsRoot(), "models");
}

function managedLlamaPresetPath(): string {
  return join(localModelsRoot(), "lmstudio-presets.ini");
}

function managedLlamaPidFile(): string {
  return join(localModelsRoot(), "llama-server.pid");
}

/** Hash of the preset file the running router started with ("" for none). */
function managedLlamaPresetHashFile(): string {
  return join(localModelsRoot(), "llama-server.preset-hash");
}

function findLlamaServerBinary(): string | null {
  const exe = process.platform === "win32" ? "llama-server.exe" : "llama-server";
  const managed = findFileRecursive(managedLlamaBinDir(), exe, 3);
  if (managed) return managed;
  return findOnPath("llama-server");
}

function findFileRecursive(dir: string, targetName: string, depth: number): string | null {
  if (depth < 0 || !existsSync(dir)) return null;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) return full;
      if (entry.isDirectory()) {
        const nested = findFileRecursive(full, targetName, depth - 1);
        if (nested) return nested;
      }
    }
  } catch {}
  return null;
}

function ollamaOrigin(): string {
  const raw = process.env.OLLAMA_HOST?.trim();
  if (!raw) return "http://127.0.0.1:11434";
  const host = raw.replace(/\/+$/u, "");
  // Ollama uses the scheme's default port for URLs and 11434 for bare hosts.
  if (/^https?:\/\//iu.test(raw)) return host;
  if (host === "127.0.0.1" || host === "0.0.0.0") return "http://127.0.0.1:11434";
  if (host === "[::1]" || host === "[::]") return "http://[::1]:11434";
  if (host.toLowerCase() === "localhost") return `http://${host}:11434`;
  return `http://${host}`;
}

function ollamaModelsDir(): string {
  return process.env.OLLAMA_MODELS?.trim() || join(homedir(), ".ollama", "models");
}

function canStartOllama(): boolean {
  return (
    findOnPath("ollama") !== null ||
    (process.platform === "darwin" && existsSync("/Applications/Ollama.app"))
  );
}

function ramScaledOllamaContextWindow(): number {
  const ramGb = Math.max(4, Math.round(totalmem() / 1024 ** 3));
  if (ramGb <= 12) return 16384;
  if (ramGb < 48) return 32768;
  if (ramGb < 96) return 65536;
  return 262144;
}

function defaultOllamaContextWindow(): number {
  const configured = Number(process.env.OLLAMA_CONTEXT_LENGTH);
  return Number.isFinite(configured) && configured >= 2048
    ? Math.min(configured, 262144)
    : ramScaledOllamaContextWindow();
}

function localModelMaxTokens(contextWindow: number): number {
  // Leave half the window for input; thinking models need the other half up to 16k (#4111, #4372).
  return Math.min(16384, Math.floor(contextWindow / 2));
}

function safeReaddir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith("."));
  } catch {
    return [];
  }
}

/** Reads installed Ollama models from `<models>/manifests` without waking the Ollama daemon. */
export function listOllamaManifestModels(
  manifestsDir: string,
  baseUrl = `${ollamaOrigin()}/v1`,
  unusable: UnusableLocalRecord = { models: {}, lmStudioFormats: {} },
): DetectedLocalModel[] {
  if (!existsSync(manifestsDir)) return [];
  const contextWindow = defaultOllamaContextWindow();
  const maxTokens = localModelMaxTokens(contextWindow);
  const names: string[] = [];
  for (const registry of safeReaddir(manifestsDir)) {
    if (!registry.isDirectory()) continue;
    for (const namespace of safeReaddir(join(manifestsDir, registry.name))) {
      if (!namespace.isDirectory()) continue;
      for (const model of safeReaddir(join(manifestsDir, registry.name, namespace.name))) {
        if (!model.isDirectory()) continue;
        for (const tag of safeReaddir(join(manifestsDir, registry.name, namespace.name, model.name))) {
          if (!tag.isFile()) continue;
          const name =
            registry.name === "registry.ollama.ai" || registry.name === "ollama.com"
              ? namespace.name === "library"
                ? `${model.name}:${tag.name}`
                : `${namespace.name}/${model.name}:${tag.name}`
              : `${registry.name}/${namespace.name}/${model.name}:${tag.name}`;
          if (isEmbeddingModelName(name) || unusable.models[unusableModelKey("ollama", name)]) {
            continue;
          }
          names.push(name);
          if (names.length >= 24) break;
        }
        if (names.length >= 24) break;
      }
      if (names.length >= 24) break;
    }
    if (names.length >= 24) break;
  }
  return names.map((name) => ({
    id: name,
    name: resolveLocalModelDisplayName(name),
    engine: "ollama",
    baseUrl,
    apiKey: "ollama",
    contextWindow,
    maxTokens,
    reasoning: REASONING_NAME_RE.test(name),
    vision: /vl|vision/iu.test(name),
    tools: true,
  }));
}

async function fetchJson<T>(
  url: string,
  options: { method?: string; body?: unknown; timeoutMs: number; signal?: AbortSignal },
): Promise<T | null> {
  try {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const response = await fetch(url, {
      method: options.method ?? "GET",
      ...(options.body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(options.body),
          }
        : {}),
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

function ollamaTrainedCtx(modelInfo: Record<string, unknown> | undefined): number | undefined {
  for (const [k, v] of Object.entries(modelInfo ?? {})) {
    if (k.endsWith(".context_length") && typeof v === "number" && v >= 2048) return v;
  }
  return undefined;
}

const GO_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
};

/** Decodes a Go-quoted string body, the format of Ollama's /api/show parameters. */
function unquoteGo(value: string): string {
  return value.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/gu, (_, e: string) =>
    e.length > 1 ? String.fromCodePoint(Number.parseInt(e.slice(1), 16)) : (GO_ESCAPES[e] ?? e),
  );
}

/**
 * An Ollama we did not start (e.g. Ollama.app) loads models at its own default, often 4096
 * tokens, too small for an agent prompt. Bakes the context size into the model as num_ctx,
 * capped at its trained size. Resends its stop tokens: Ollama replaces them for Gemma 4.
 */
async function ensureOllamaContext(
  modelId: string,
  contextWindow: number,
  signal?: AbortSignal,
  force = false,
): Promise<void> {
  const origin = ollamaOrigin();
  const shown = await fetchJson<{ parameters?: string; model_info?: Record<string, unknown> }>(
    `${origin}/api/show`,
    { method: "POST", body: { model: modelId }, timeoutMs: 10_000, ...(signal ? { signal } : {}) },
  );
  signal?.throwIfAborted();
  if (!shown) throw new LocalModelLoadError("Ollama is not reachable.", false);
  const params = shown.parameters ?? "";
  const numCtx = Math.min(contextWindow, ollamaTrainedCtx(shown.model_info) ?? contextWindow);
  if (!force && Number(/^num_ctx\s+(\d+)/mu.exec(params)?.[1]) >= numCtx) return;
  const stop = [...params.matchAll(/^stop\s+"(.*)"$/gmu)].map((m) => unquoteGo(m[1] ?? ""));
  const created = await fetchJson<{ status?: string }>(`${origin}/api/create`, {
    method: "POST",
    body: {
      model: modelId,
      from: modelId,
      parameters: { num_ctx: numCtx, ...(stop.length > 0 ? { stop } : {}) },
      stream: false,
    },
    timeoutMs: 120_000,
    ...(signal ? { signal } : {}),
  });
  signal?.throwIfAborted();
  if (created?.status !== "success") {
    if (!force) await markLocalModelUnusable("ollama", modelId);
    throw new LocalModelLoadError(`Ollama could not set the context size of ${modelId}.`, !force);
  }
}

/** A remote `OLLAMA_HOST`, as over a VPN, can take seconds to answer: one deadline per probe. */
const REMOTE_OLLAMA_TIMEOUT_MS = 3_000;
/** After a remote Ollama misses that deadline, probes answer from its last list for this long. */
const REMOTE_OLLAMA_RETRY_MS = 30_000;
/**
 * The remote Ollama: its last good list (never set from a failure), its one probe in flight, and
 * until when probes skip it because the last one missed the deadline.
 */
let remoteOllama: {
  origin: string;
  models: DetectedLocalModel[] | null;
  missedUntil: number;
  inFlight: Promise<DetectedLocalModel[] | null> | null;
} | null = null;

// Keep only the last local scan's model details. Loaded context still comes from /api/ps.
let localOllamaScan = 0;
let localOllamaDetails = new Map<string, { caps: string[]; trainedCtx: number | undefined; numCtx: number }>();

async function probeOllama(
  timeoutMs: number,
  unusable: UnusableLocalRecord = { models: {}, lmStudioFormats: {} },
): Promise<{
  running: boolean;
  baseUrl: string;
  models: DetectedLocalModel[];
}> {
  const origin = ollamaOrigin();
  const baseUrl = `${origin}/v1`;
  if (!isLocalOrigin(origin)) {
    if (remoteOllama?.origin !== origin) {
      remoteOllama = { origin, models: null, missedUntil: 0, inFlight: null };
    }
    const remote = remoteOllama;
    if (!remote.inFlight && Date.now() >= remote.missedUntil) {
      const deadline = AbortSignal.timeout(REMOTE_OLLAMA_TIMEOUT_MS);
      const previous = remote.models ?? [];
      remote.inFlight = listOllamaModels(
        origin,
        REMOTE_OLLAMA_TIMEOUT_MS,
        unusable,
        null,
        deadline,
        previous,
      )
        .then((listed) => {
          if (listed) remote.models = listed;
          if (deadline.aborted)
            remote.missedUntil = Date.now() + REMOTE_OLLAMA_RETRY_MS;
          return listed;
        })
        .finally(() => {
          remote.inFlight = null;
        });
    }
    const listed = remote.inFlight ? await remote.inFlight : null;
    // This disk's manifests are not the remote Ollama's models.
    const models = (listed ?? remote.models ?? []).filter(
      (m) => !unusable.models[unusableModelKey("ollama", m.id)],
    );
    return { running: listed !== null, baseUrl, models };
  }
  const listed = await listOllamaModels(origin, timeoutMs, unusable, ++localOllamaScan);
  if (listed) return { running: true, baseUrl, models: listed };
  const models: DetectedLocalModel[] = [];
  if (canStartOllama()) {
    const seen = new Set<string>();
    for (const folder of ["manifests-v2", "manifests"]) {
      for (const model of listOllamaManifestModels(
        join(ollamaModelsDir(), folder),
        baseUrl,
        unusable,
      )) {
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        models.push(model);
        if (models.length >= 24) break;
      }
      if (models.length >= 24) break;
    }
  }
  return { running: false, baseUrl, models };
}

/**
 * A running Ollama's models, or null when it does not list them. `signal` ends every request; a
 * model it gives no details for keeps the ones in `previous`.
 */
async function listOllamaModels(
  origin: string,
  timeoutMs: number,
  unusable: UnusableLocalRecord,
  localScan: number | null,
  signal?: AbortSignal,
  previous: readonly DetectedLocalModel[] = [],
): Promise<DetectedLocalModel[] | null> {
  const baseUrl = `${origin}/v1`;
  const [tags, ps] = await Promise.all([
    fetchJson<{ models?: Array<{ name?: string; model?: string; digest?: string; modified_at?: string }> }>(
      `${origin}/api/tags`,
      {
        timeoutMs,
        ...(signal ? { signal } : {}),
      },
    ),
    fetchJson<{
      models?: Array<{
        name?: string;
        model?: string;
        context_length?: number;
      }>;
    }>(`${origin}/api/ps`, { timeoutMs, ...(signal ? { signal } : {}) }),
  ]);
  if (!tags || !Array.isArray(tags.models)) return null;
  const models = tags.models
    .map((m) => ({
      name: typeof m.name === "string" ? m.name : typeof m.model === "string" ? m.model : "",
      digest: m.digest,
      modified: m.modified_at,
    }))
    .filter(
      ({ name }) =>
        name.length > 0 &&
        !isEmbeddingModelName(name) &&
        !unusable.models[unusableModelKey("ollama", name)],
    )
    .slice(0, 24);

  const liveCtxByName = new Map<string, number>();
  for (const m of ps?.models ?? []) {
    const key = m.name ?? m.model;
    if (key && typeof m.context_length === "number" && m.context_length >= 2048) {
      liveCtxByName.set(key, m.context_length);
    }
  }
  const defaultOllamaCap = defaultOllamaContextWindow();

  const next: typeof localOllamaDetails = new Map();
  const inspected = await Promise.all(
    models.map(async ({ name, digest, modified }): Promise<DetectedLocalModel | null> => {
      const key = localScan !== null && typeof digest === "string" && digest
        ? JSON.stringify([origin, name, digest, modified])
        : null;
      const cached = key ? localOllamaDetails.get(key) : undefined;
      const info = cached ? null : await fetchJson<{
        capabilities?: string[];
        model_info?: Record<string, unknown>;
        parameters?: string;
      }>(`${origin}/api/show`, {
        method: "POST",
        body: { name },
        timeoutMs: Math.max(timeoutMs, 450),
        ...(signal ? { signal } : {}),
      });
      const kept = info || cached ? undefined : previous.find((m) => m.id === name);
      if (kept) return kept;
      const details = cached ?? {
        caps: Array.isArray(info?.capabilities) ? info.capabilities.map((c) => c.toLowerCase()) : [],
        trainedCtx: ollamaTrainedCtx(info?.model_info),
        numCtx: Number(/^num_ctx\s+(\d+)/mu.exec(info?.parameters ?? "")?.[1]),
      };
      if (key && (info || cached)) next.set(key, details);
      const { caps, trainedCtx, numCtx } = details;
      if (caps.includes("embedding") && !caps.includes("completion")) return null;
      // A model's own num_ctx wins: Ollama reloads the model with it on the next request,
      // capped at the trained size.
      const contextWindow =
        numCtx >= 2048
          ? Math.min(numCtx, trainedCtx ?? numCtx, 262144)
          : (liveCtxByName.get(name) ?? Math.min(trainedCtx ?? defaultOllamaCap, defaultOllamaCap));
      return {
        id: name,
        name: resolveLocalModelDisplayName(name),
        engine: "ollama",
        baseUrl,
        apiKey: "ollama",
        contextWindow,
        maxTokens: localModelMaxTokens(contextWindow),
        reasoning: caps.includes("thinking") || REASONING_NAME_RE.test(name),
        vision: caps.includes("vision"),
        tools: caps.length === 0 || caps.includes("tools"),
      };
    }),
  );
  if (localScan === localOllamaScan) localOllamaDetails = next;
  return inspected.filter((m): m is DetectedLocalModel => m !== null);
}

interface ProbedLmStudioModel {
  model: DetectedLocalModel;
  format: string | null;
  loaded: boolean;
}

function filterRunnableLmStudioModels(
  entries: readonly ProbedLmStudioModel[],
  runtimes: LmStudioRuntimeSupport | null,
  unusable: UnusableLocalRecord,
): DetectedLocalModel[] {
  const out: DetectedLocalModel[] = [];
  for (const entry of entries) {
    // A model already loaded in LM Studio RAM is proven runnable regardless of runtime probes.
    if (entry.loaded) {
      out.push(entry.model);
      continue;
    }
    if (unusable.models[unusableModelKey("lmstudio", entry.model.id)]) continue;
    const format = entry.format?.toLowerCase() ?? null;
    if (runtimes !== null) {
      if (format === "gguf" && !runtimes.gguf) continue;
      if (format === "mlx" && !runtimes.mlx) continue;
      if (format === null && !runtimes.gguf && !runtimes.mlx) continue;
    } else if (format && unusable.lmStudioFormats[format]) {
      continue;
    }
    out.push(entry.model);
  }
  return out;
}

async function probeLmStudioRaw(timeoutMs: number): Promise<{
  running: boolean;
  baseUrl: string;
  entries: ProbedLmStudioModel[];
}> {
  const origin = lmStudioOrigin();
  const baseUrl = `${origin}/v1`;
  interface LmStudioEntry {
    key?: string;
    id?: string;
    display_name?: string;
    type?: string;
    format?: string;
    loaded_instances?: Array<{ config?: { context_length?: number } }>;
    max_context_length?: number;
    capabilities?: { vision?: boolean; trained_for_tool_use?: boolean };
  }
  const native = await fetchJson<{
    models?: LmStudioEntry[];
    data?: LmStudioEntry[];
  }>(`${origin}/api/v1/models`, { timeoutMs });

  const entries = native?.models ?? native?.data;
  if (Array.isArray(entries)) {
    const probed: ProbedLmStudioModel[] = [];
    for (const item of entries) {
      const id = item.key ?? item.id ?? "";
      if (!id || item.type === "embedding" || item.type === "embeddings" || isEmbeddingModelName(id)) {
        continue;
      }
      // A loaded model runs with the context it was loaded with, not the most it supports.
      const rawCtx =
        item.loaded_instances?.[0]?.config?.context_length ??
        item.max_context_length;
      const contextWindow =
        typeof rawCtx === "number" && rawCtx >= 2048
          ? Math.min(rawCtx, 262144)
          : 32768;
      const caps = item.capabilities;
      probed.push({
        format: typeof item.format === "string" ? item.format : "gguf",
        loaded: Array.isArray(item.loaded_instances) && item.loaded_instances.length > 0,
        model: {
          id,
          name: resolveLocalModelDisplayName(id, item.display_name),
          engine: "lmstudio",
          baseUrl,
          apiKey: "lm-studio",
          contextWindow,
          maxTokens: localModelMaxTokens(contextWindow),
          reasoning: REASONING_NAME_RE.test(id),
          vision: Boolean(caps?.vision),
          tools: caps?.trained_for_tool_use ?? true,
        },
      });
    }
    return { running: true, baseUrl, entries: probed };
  }

  const openai = await fetchJson<{ data?: Array<{ id?: string }> }>(`${baseUrl}/models`, { timeoutMs });
  if (!openai || !Array.isArray(openai.data)) {
    return { running: false, baseUrl, entries: [] };
  }
  const probed: ProbedLmStudioModel[] = openai.data
    .map((item) => item.id ?? "")
    .filter((id) => id.length > 0 && !isEmbeddingModelName(id))
    .map((id) => ({
      format: null,
      loaded: false,
      model: {
        id,
        name: resolveLocalModelDisplayName(id),
        engine: "lmstudio",
        baseUrl,
        apiKey: "lm-studio",
        contextWindow: 32768,
        maxTokens: localModelMaxTokens(32768),
        reasoning: REASONING_NAME_RE.test(id),
        vision: false,
        tools: true,
      },
    }));
  return { running: true, baseUrl, entries: probed };
}

function isValidContextWindow(ctx: unknown): ctx is number {
  return typeof ctx === "number" && Number.isSafeInteger(ctx) && ctx >= 2048;
}

/** The fixed --ctx-size a llama.cpp router starts this model with (--fit never shrinks it), or 0. */
function pinnedContextSize(args: unknown): number {
  if (!Array.isArray(args)) return 0;
  let size = "";
  args.forEach((arg, i) => {
    const [name, inline] = String(arg).split(/=(.*)/su);
    if (name === "-c" || name === "--ctx-size")
      size = inline ?? `${args[i + 1]}`;
  });
  return /^[1-9]\d*$/u.test(size) ? Number(size) : 0;
}

async function probeOpenAiLocal(
  origin: string,
  engine: LocalEngineId,
  apiKey: string,
  timeoutMs: number,
): Promise<{ running: boolean; baseUrl: string; models: DetectedLocalModel[] }> {
  const baseUrl = `${origin}/v1`;
  const payload = await fetchJson<{
    data?: Array<{
      id?: string;
      owned_by?: string;
      context_length?: number;
      max_model_len?: number;
      meta?: { n_ctx?: number; n_ctx_train?: number } | null;
      status?: { args?: unknown } | null;
      architecture?: { input_modalities?: string[] };
    }>;
  }>(`${baseUrl}/models`, { timeoutMs });
  if (!payload || !Array.isArray(payload.data)) {
    return { running: false, baseUrl, models: [] };
  }
  const entries = payload.data.flatMap((item) => {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || isEmbeddingModelName(id)) return [];
    const listedCtx = [item.meta?.n_ctx, item.max_model_len].find(
      isValidContextWindow,
    );
    // Unloaded llama.cpp models can omit meta. MLX and vLLM can share the
    // same port, but llama.cpp's /props says nothing about their windows.
    const owner = typeof item.owned_by === "string" ? item.owned_by : "";
    const isMlx = /mlx/iu.test(owner);
    const canUseProps = !isMlx && !/vllm/iu.test(owner);
    return [{ item, id, listedCtx, isMlx, canUseProps }];
  });
  const props = entries.some(
    ({ item, listedCtx, canUseProps }) =>
      canUseProps && !listedCtx && (engine === "llamacpp" || item.meta),
  )
    ? await fetchJson<{
        role?: string;
        build_info?: string;
        default_generation_settings?: { n_ctx?: number };
      }>(`${origin}/props`, { timeoutMs })
    : null;
  const propsCtx = props?.default_generation_settings?.n_ctx;
  // A router says n_ctx 0 in /props. Since b13515 (llama.cpp 3e3b48794) it lists the
  // size each request gets as context_length, at most the pinned size padded to 256:
  // before, the trained size. Builds without Git say b0. Our server's saved smaller
  // cap wins, as every restart uses it.
  const build = Number(/^b(\d+)-/u.exec(`${props?.build_info}`)?.[1]);
  const slotSizes = props?.role === "router" && build >= 13515;
  const cap = managedLlamaWindowCap(baseUrl)?.contextWindow;
  const models: DetectedLocalModel[] = [];
  for (const { item, id, listedCtx, isMlx, canUseProps } of entries) {
    const detectedEngine: LocalEngineId =
      engine === "vllm" && isMlx ? "mlx" : engine;
    const pinned = pinnedContextSize(item.status?.args);
    const routerCtx =
      slotSizes &&
      canUseProps &&
      isValidContextWindow(item.context_length) &&
      item.context_length <= Math.ceil(pinned / 256) * 256
        ? Math.min(item.context_length, cap ?? item.context_length)
        : undefined;
    const runtimeCtx =
      listedCtx ?? routerCtx ?? (canUseProps ? propsCtx : undefined);
    const hasRuntimeCtx = isValidContextWindow(runtimeCtx);
    let contextWindow: number;
    if (hasRuntimeCtx) {
      contextWindow = Math.min(runtimeCtx, 262144);
    } else {
      // llama.cpp reports training capacity even when no context is allocated.
      const trainedCtx = [item.meta?.n_ctx_train, item.context_length].find(
        isValidContextWindow,
      );
      const managedCtx = effectiveManagedLlamaCtx();
      // MLX and vLLM can report only context_length on port 8080 too.
      const bareContextLength =
        (!canUseProps || engine === "vllm") &&
        !item.meta &&
        item.max_model_len == null;
      contextWindow = Math.min(
        trainedCtx ?? managedCtx,
        bareContextLength ? 262144 : managedCtx,
      );
    }
    const modalities = item.architecture?.input_modalities;
    const hasVisionModality = Array.isArray(modalities) && modalities.includes("image");
    models.push({
      id,
      name: resolveLocalModelDisplayName(id),
      engine: detectedEngine,
      baseUrl,
      apiKey,
      contextWindow,
      ...(hasRuntimeCtx ? { runtimeContext: true } : {}),
      maxTokens: localModelMaxTokens(contextWindow),
      reasoning: REASONING_NAME_RE.test(id),
      vision: hasVisionModality || /vl|vision/iu.test(id),
      tools: true,
    });
  }
  return { running: true, baseUrl, models };
}

export async function detectLocalInference(options?: {
  timeoutMs?: number;
  /** Lets a stopped built-in engine start once when its model files changed since it last listed them. */
  autoStartManaged?: boolean;
  /** Only the server process should pass true, so bridges/plugins stay read-only. */
  syncLmStudioFallbacks?: boolean;
}): Promise<LocalInferenceState> {
  const timeoutMs = options?.timeoutMs ?? 450;
  const unusable = readUnusableLocalRecord();
  // An Ollama pull that was never checked stays hidden until a download checks or deletes it.
  for (const tag of readFallbackManifest(unverifiedOllamaTagsPath())) {
    unusable.models[unusableModelKey("ollama", tag)] = Date.now();
  }
  const lmsCli = findLmsBinary();
  let [ollama, lmstudioRaw, llamaManaged, llama8080, vllm8000] = await Promise.all([
    probeOllama(timeoutMs, unusable),
    probeLmStudioRaw(timeoutMs),
    probeOpenAiLocal(`http://127.0.0.1:${LLAMACPP_PORT}`, "llamacpp", "llamacpp", timeoutMs),
    probeOpenAiLocal("http://127.0.0.1:8080", "llamacpp", "llamacpp", timeoutMs),
    probeOpenAiLocal("http://127.0.0.1:8000", "vllm", "local", timeoutMs),
  ]);
  // Only run `lms runtime ls` when LM Studio is already listening — running `lms`
  // while LM Studio is closed silently wakes up LM Studio's background service.
  const lmStudioRuntimes = lmstudioRaw.running
    ? await probeLmStudioRuntimes(lmsCli, timeoutMs)
    : null;
  const lmstudio = {
    running: lmstudioRaw.running,
    baseUrl: lmstudioRaw.baseUrl,
    models: filterRunnableLmStudioModels(lmstudioRaw.entries, lmStudioRuntimes, unusable),
  };
  const lmStudioCanRunGguf =
    lmStudioRuntimes !== null ? lmStudioRuntimes.gguf : !unusable.lmStudioFormats.gguf;
  // Only mutate fallback symlinks when explicitly opted in (server process) AND we have a
  // definitive answer from LM Studio (never delete fallbacks on a timeout/unknown probe).
  if (options?.syncLmStudioFallbacks && findLlamaServerBinary() !== null) {
    const definitiveMissingGguf =
      lmStudioRuntimes?.gguf === false || Boolean(unusable.lmStudioFormats.gguf);
    const definitiveHasGguf = lmStudioRuntimes?.gguf === true;
    const fallbackLinksChanged = definitiveMissingGguf
      ? await syncLmStudioGgufFallbacks(true)
      : definitiveHasGguf
        ? await syncLmStudioGgufFallbacks(false)
        : false;
    const origin = `http://127.0.0.1:${LLAMACPP_PORT}`;
    const presetStale = llamaManaged.running && (await isManagedPresetStale());
    if (fallbackLinksChanged && llamaManaged.running && !presetStale) {
      await fetchJson(`${origin}/v1/models?reload=1`, { timeoutMs: 2_000 });
      llamaManaged = await probeOpenAiLocal(origin, "llamacpp", "llamacpp", Math.max(timeoutMs, 1_000));
    }
    // A reload doesn't read presets, so the router restarts when the preset file changed.
    const emptyAfterSync =
      fallbackLinksChanged && llamaManaged.models.length === 0 && options?.autoStartManaged;
    if (llamaManaged.running && (emptyAfterSync || presetStale)) {
      await restartManagedLlamaServer();
      llamaManaged = await probeOpenAiLocal(origin, "llamacpp", "llamacpp", Math.max(timeoutMs, 1_000));
    }
  }
  // The built-in engine's last list is saved, so it never starts just to be listed.
  if (hasManagedGgufFiles() && findLlamaServerBinary() !== null) {
    const listPath = join(localModelsRoot(), "llama-models.json");
    const savedJson = await readFile(listPath, "utf8").catch(() => "{}");
    const saved = parseManagedModelList(savedJson);
    const files = await managedModelFilesKey();
    if (
      options?.autoStartManaged &&
      !llamaManaged.running &&
      saved.files !== files &&
      (await ensureManagedLlamaRunning().catch(() => false))
    ) {
      llamaManaged = await probeOpenAiLocal(
        `http://127.0.0.1:${LLAMACPP_PORT}`,
        "llamacpp",
        "llamacpp",
        Math.max(timeoutMs, 1_000),
      );
    }
    if (!llamaManaged.running) {
      llamaManaged.models = saved.models;
    } else if (llamaManaged.models.length > 0) {
      const json = JSON.stringify({ files, models: llamaManaged.models });
      if (json !== savedJson) await writeJsonRecord(listPath, json);
    }
  }

  const ollamaCli = findOnPath("ollama");
  const ollamaInstalled =
    ollama.running ||
    ollamaCli !== null ||
    existsSync("/Applications/Ollama.app") ||
    existsSync(ollamaModelsDir());
  const lmStudioHasAnyRuntime =
    lmStudioRuntimes === null || lmStudioRuntimes.gguf || lmStudioRuntimes.mlx;
  const lmStudioInstalled =
    lmstudio.running ||
    (lmStudioHasAnyRuntime &&
      (lmsCli !== null ||
        existsSync("/Applications/LM Studio.app") ||
        existsSync(join(homedir(), ".lmstudio", "models"))));
  const llamaInstalled =
    llamaManaged.running ||
    llama8080.running ||
    findLlamaServerBinary() !== null ||
    hasManagedGgufFiles();

  const llamaRunning = llamaManaged.running || llama8080.running;
  const llamaBaseUrl = llamaManaged.running
    ? llamaManaged.baseUrl
    : llama8080.running
      ? llama8080.baseUrl
      : `http://127.0.0.1:${LLAMACPP_PORT}/v1`;
  // Both live and saved router lists can name each shard separately, with or without .gguf.
  const llamaModels = llamaManaged.models.filter(({ id }) => {
    const shard = id.match(/-(\d{5})-of-\d{5}(?:\.gguf)?$/iu);
    return !shard || shard[1] === "00001";
  });
  const seenLlama = new Set(llamaModels.map((m) => m.id));
  for (const m of llama8080.models) {
    if (!seenLlama.has(m.id)) llamaModels.push(m);
  }

  const engines: LocalEngineStatus[] = [
    {
      id: "ollama",
      name: "Ollama",
      baseUrl: ollama.baseUrl,
      running: ollama.running,
      installed: ollamaInstalled,
      modelCount: ollama.models.length,
    },
    {
      id: "lmstudio",
      name: "LM Studio",
      baseUrl: lmstudio.baseUrl,
      running: lmstudio.running,
      installed: lmStudioInstalled,
      modelCount: lmstudio.models.length,
    },
    {
      id: "llamacpp",
      name: "llama.cpp",
      baseUrl: llamaBaseUrl,
      running: llamaRunning,
      installed: llamaInstalled,
      modelCount: llamaModels.length,
    },
  ];
  if (vllm8000.running) {
    const isMlx = vllm8000.models.some((m) => m.engine === "mlx");
    engines.push({
      id: isMlx ? "mlx" : "vllm",
      name: isMlx ? "MLX" : "vLLM",
      baseUrl: vllm8000.baseUrl,
      running: true,
      installed: true,
      modelCount: vllm8000.models.length,
    });
  }

  const models = withDistinctLocalModelNames([
    ...ollama.models,
    ...lmstudio.models,
    ...llamaModels,
    ...vllm8000.models,
  ]);
  const preferredDownloadEngine: DownloadableLocalEngineId =
    ollama.running || ollamaCli !== null
      ? "ollama"
      : lmsCli !== null && lmStudioCanRunGguf
        ? "lmstudio"
        : "llamacpp";

  return {
    totalRamGb: Math.max(4, Math.round(totalmem() / 1024 ** 3)),
    engines,
    models,
    preferredDownloadEngine,
  };
}

function parseManagedModelList(json: string): { files?: string; models: DetectedLocalModel[] } {
  try {
    return { models: [], ...JSON.parse(json) };
  } catch {
    return { models: [] };
  }
}

/** Changes when a model file or an LM Studio preset comes or goes. */
async function managedModelFilesKey(): Promise<string> {
  const names = safeReaddir(managedLlamaModelsDir()).map((entry) => entry.name);
  return [...names.filter((name) => !name.endsWith(".part")).sort(), await managedPresetHash()].join("\n");
}

function hasManagedGgufFiles(): boolean {
  if (existsSync(managedLlamaPresetPath())) return true;
  const dir = managedLlamaModelsDir();
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir).some((name) => {
      if (name.startsWith(".") || name.endsWith(".part")) return false;
      if (name.toLowerCase().endsWith(".gguf")) return true;
      try {
        const st = statSync(join(dir, name));
        return st.isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

let cachedCatalog: { fetchedAt: number; models: StarterLocalModel[] } | null = null;

export function isValidStarterLocalModel(entry: unknown): entry is StarterLocalModel {
  if (typeof entry !== "object" || entry === null) return false;
  const m = entry as Partial<StarterLocalModel>;
  return (
    typeof m.id === "string" &&
    SAFE_ID_RE.test(m.id) &&
    typeof m.displayName === "string" &&
    m.displayName.trim().length > 0 &&
    typeof m.description === "string" &&
    typeof m.minRamGb === "number" &&
    Number.isFinite(m.minRamGb) &&
    m.minRamGb > 0 &&
    typeof m.sizeGb === "number" &&
    Number.isFinite(m.sizeGb) &&
    m.sizeGb > 0 &&
    typeof m.contextWindow === "number" &&
    Number.isFinite(m.contextWindow) &&
    m.contextWindow >= 2048 &&
    typeof m.ollamaTag === "string" &&
    SAFE_OLLAMA_TAG_RE.test(m.ollamaTag) &&
    (m.minOllamaVersion === undefined || typeof m.minOllamaVersion === "string") &&
    typeof m.hfRepo === "string" &&
    SAFE_HF_REPO_RE.test(m.hfRepo) &&
    typeof m.ggufFile === "string" &&
    SAFE_GGUF_RE.test(m.ggufFile) &&
    typeof m.revision === "string" &&
    GIT_COMMIT_RE.test(m.revision) &&
    typeof m.sha256 === "string" &&
    SHA256_RE.test(m.sha256) &&
    (m.ollamaSha256 === undefined ||
      (Array.isArray(m.ollamaSha256) &&
        m.ollamaSha256.length <= 16 &&
        m.ollamaSha256.every((hash) => typeof hash === "string" && SHA256_RE.test(hash))))
  );
}

export async function fetchStarterLocalModels(
  totalRamGb = Math.max(4, Math.round(totalmem() / 1024 ** 3)),
): Promise<StarterLocalModel[]> {
  let raw = cachedCatalog && Date.now() - cachedCatalog.fetchedAt < STARTER_CATALOG_CACHE_MS
    ? cachedCatalog.models
    : null;
  if (!raw) {
    const remote = await fetchJson<unknown>(STARTER_CATALOG_URL, { timeoutMs: 2_500 });
    if (Array.isArray(remote)) {
      const valid = remote.filter(isValidStarterLocalModel);
      if (valid.length > 0) {
        raw = valid;
        cachedCatalog = { fetchedAt: Date.now(), models: valid };
      }
    }
  }
  return (raw ?? [...FALLBACK_STARTER_LOCAL_MODELS]).map((item) => ({
    ...item,
    recommended: item.minRamGb <= totalRamGb,
  }));
}

async function waitForUrlOk(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
  child?: ChildProcess,
): Promise<boolean> {
  let childExited = child ? child.exitCode !== null || child.signalCode !== null : false;
  const onExit = () => {
    childExited = true;
  };
  child?.once("exit", onExit);
  child?.once("error", onExit);
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted || childExited) return false;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(800) });
        if (res.ok) return true;
      } catch {}
      if (signal?.aborted || childExited) return false;
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(done, 350);
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          child?.off("exit", done);
          child?.off("error", done);
          resolveWait();
        }
        signal?.addEventListener("abort", done, { once: true });
        child?.once("exit", done);
        child?.once("error", done);
      });
    }
    return false;
  } finally {
    child?.off("exit", onExit);
    child?.off("error", onExit);
  }
}

const ENGINE_DISPLAY_NAMES: Record<DownloadableLocalEngineId, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
};

const engineStartInFlight = new Map<DownloadableLocalEngineId, Promise<boolean>>();
const ensuredOllamaContextModels = new Set<string>();

/** Modern Ollama (>= 0.14) picks a large VRAM-based default context on >= 48 GB machines. */
const OLLAMA_VRAM_CTX_MIN_VERSION = "0.14.0";

/**
 * Best-effort check before sending to any Ollama model: on low-RAM machines or older Ollama
 * that still default to 4096 tokens, bakes a RAM-scaled `num_ctx` once per process so the
 * prompt is not rejected. Never overwrites models on >= 48 GB machines running modern Ollama,
 * where Ollama's own VRAM-based default (up to 262k) and Settings UI already apply.
 */
async function ensureOllamaModelContextBestEffort(
  modelId: string,
  signal?: AbortSignal,
): Promise<void> {
  if (ensuredOllamaContextModels.has(modelId)) return;
  const origin = ollamaOrigin();
  const shown = await fetchJson<{ parameters?: string; model_info?: Record<string, unknown> }>(
    `${origin}/api/show`,
    { method: "POST", body: { model: modelId }, timeoutMs: 5_000, ...(signal ? { signal } : {}) },
  );
  if (!shown) return;
  const params = shown.parameters ?? "";
  const trained = ollamaTrainedCtx(shown.model_info);
  const desired = defaultOllamaContextWindow();
  const numCtx = Math.min(desired, trained ?? desired);
  const existing = Number(/^num_ctx\s+(\d+)/mu.exec(params)?.[1]);
  const minCtx = Math.min(16384, numCtx);
  if (numCtx <= 4096 || (Number.isFinite(existing) && existing >= minCtx)) {
    ensuredOllamaContextModels.add(modelId);
    return;
  }
  const ramGb = Math.max(4, Math.round(totalmem() / 1024 ** 3));
  if (!Number.isFinite(existing) && ramGb >= 48) {
    const version = (
      await fetchJson<{ version?: string }>(`${origin}/api/version`, {
        timeoutMs: 1_500,
        ...(signal ? { signal } : {}),
      })
    )?.version;
    if (
      version &&
      version.localeCompare(OLLAMA_VRAM_CTX_MIN_VERSION, "en", { numeric: true }) >= 0
    ) {
      ensuredOllamaContextModels.add(modelId);
      return;
    }
  }
  const stop = [...params.matchAll(/^stop\s+"(.*)"$/gmu)].map((m) => unquoteGo(m[1] ?? ""));
  const created = await fetchJson<{ status?: string }>(`${origin}/api/create`, {
    method: "POST",
    body: {
      model: modelId,
      from: modelId,
      parameters: { num_ctx: numCtx, ...(stop.length > 0 ? { stop } : {}) },
      stream: false,
    },
    timeoutMs: 30_000,
    ...(signal ? { signal } : {}),
  });
  if (created?.status === "success") {
    ensuredOllamaContextModels.add(modelId);
  }
}

/** Maps a Pi or Hermes model id (`ollama/...`, `custom:ollama:...`, etc.) to its local engine, or null. */
export function localEngineForModel(
  model: string | null | undefined,
): DownloadableLocalEngineId | null {
  const raw = model
    ?.trim()
    .match(/^(?:custom:)?(ollama|lmstudio|lm-studio|llamacpp|llama\.cpp)(?:[:/]|$)/iu)?.[1]
    ?.toLowerCase();
  if (raw === "ollama") return "ollama";
  if (raw === "lmstudio" || raw === "lm-studio") return "lmstudio";
  if (raw === "llamacpp" || raw === "llama.cpp") return "llamacpp";
  return null;
}

/** Lazily starts the local inference engine needed for a model id; no-op for cloud/API models. */
export async function ensureLocalEngineForModel(
  model: string | null | undefined,
  signal?: AbortSignal,
): Promise<DownloadableLocalEngineId | null> {
  const engine = localEngineForModel(model);
  if (!engine) return null;
  const started = await startLocalEngine(engine, signal);
  if (!started) {
    if (engine === "lmstudio") {
      throw new Error(`Could not start LM Studio. Check that its server is running at ${lmStudioOrigin()}.`);
    }
    throw new Error(`Could not start ${ENGINE_DISPLAY_NAMES[engine]}.`);
  }
  // Only probe llama.cpp on explicit selection. Sending must stay stoppable while the model loads.
  if (engine === "ollama") {
    const id = model?.trim().match(/^(?:custom:)?ollama[:/](.+)$/iu)?.[1]?.trim();
    if (id) await ensureOllamaModelContextBestEffort(id, signal).catch(() => {});
  }
  return engine;
}

async function startLocalEngineUncached(
  engine: DownloadableLocalEngineId,
  signal?: AbortSignal,
): Promise<boolean> {
  if (engine === "ollama") {
    const origin = ollamaOrigin();
    // An Ollama on another computer is never started here, and needs no Ollama on this one.
    if (!isLocalOrigin(origin)) {
      const options = {
        timeoutMs: REMOTE_OLLAMA_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      };
      return (await fetchJson(`${origin}/api/tags`, options)) !== null;
    }
    if (await waitForUrlOk(`${origin}/api/tags`, 500, signal)) return true;
    if (signal?.aborted) return false;
    const bin = findOnPath("ollama");
    let server: ChildProcess | undefined;
    if (bin) {
      const ramGb = Math.max(4, Math.round(totalmem() / 1024 ** 3));
      server = spawn(bin, ["serve"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: localEngineEnv(
          process.env.OLLAMA_CONTEXT_LENGTH
            ? undefined
            : ramGb < 48
              ? { OLLAMA_CONTEXT_LENGTH: String(defaultOllamaContextWindow()) }
              : undefined,
        ),
      });
      // waitForUrlOk watches startup. A late spawn error still needs a listener.
      server.on("error", () => {});
      server.unref();
    } else if (process.platform === "darwin" && existsSync("/Applications/Ollama.app")) {
      const child = spawn("open", ["-a", "Ollama"], {
        detached: true,
        stdio: "ignore",
        env: localEngineEnv(),
      });
      child.on("error", () => {});
      child.unref();
    } else {
      throw new Error("Ollama is not installed.");
    }
    const url = `${origin}/api/tags`;
    if (await waitForUrlOk(url, 30_000, signal, server)) return true;
    if (signal?.aborted) return false;
    // Another instance may have won the port while our child was starting.
    if (await waitForUrlOk(url, 500, signal)) return true;
    throw new Error(server && (server.exitCode !== null || server.signalCode !== null || !server.pid)
      ? "Ollama exited during startup. Check that Ollama can start on this computer."
      : "Ollama did not respond within 30 seconds. Wait for it to start and try again.");
  }
  if (engine === "lmstudio") {
    const url = `${lmStudioOrigin()}/v1/models`;
    if (await waitForUrlOk(url, 500, signal)) return true;
    await clearLmStudioUnusable();
    const lms = findLmsBinary();
    if (!lms) throw new Error("LM Studio CLI (lms) is not installed.");
    await execFileAsync(lms, ["server", "start"], {
      env: localEngineEnv(),
      timeout: 15_000,
      windowsHide: true,
    });
    return waitForUrlOk(url, 8_000, signal);
  }
  if (await waitForUrlOk(`http://127.0.0.1:${LLAMACPP_PORT}/v1/models`, 500, signal)) return true;
  if (!hasManagedGgufFiles() && (await waitForUrlOk("http://127.0.0.1:8080/v1/models", 300, signal))) return true;
  return startManagedLlamaServer(signal);
}

export async function startLocalEngine(
  engine: DownloadableLocalEngineId,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (signal && engine !== "ollama") return startLocalEngineUncached(engine, signal);
  let pending = engineStartInFlight.get(engine);
  if (!pending) {
    pending = startLocalEngineUncached(engine).finally(() => {
      engineStartInFlight.delete(engine);
    });
    engineStartInFlight.set(engine, pending);
  }
  if (!signal) return pending;
  // A cancelled download stops waiting without cancelling another caller's server.
  return new Promise<boolean>((resolve, reject) => {
    const cancel = () => resolve(false);
    signal.addEventListener("abort", cancel, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

let managedLlamaStartInFlight: Promise<boolean> | null = null;

export function ensureManagedLlamaRunning(signal?: AbortSignal): Promise<boolean> {
  if (!hasManagedGgufFiles() || findLlamaServerBinary() === null) {
    return Promise.resolve(false);
  }
  if (!managedLlamaStartInFlight) {
    managedLlamaStartInFlight = startManagedLlamaServer(signal).finally(() => {
      managedLlamaStartInFlight = null;
    });
  }
  return managedLlamaStartInFlight;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

let managedLlamaRestartInFlight: Promise<boolean> | null = null;

/** Stops our router and starts it again. Overlapping callers share one restart. */
function restartManagedLlamaServer(): Promise<boolean> {
  managedLlamaRestartInFlight ??= (async () => {
    await stopManagedLlamaServer();
    const modelsUrl = `http://127.0.0.1:${LLAMACPP_PORT}/v1/models`;
    let stillUp = false;
    for (let i = 0; i < 20; i++) {
      stillUp = (await fetchJson(modelsUrl, { timeoutMs: 400 })) !== null;
      if (!stillUp) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (stillUp) return false;
    return ensureManagedLlamaRunning().catch(() => false);
  })().finally(() => {
    managedLlamaRestartInFlight = null;
  });
  return managedLlamaRestartInFlight;
}

let managedLlamaQueue: Promise<unknown> = Promise.resolve();

/** Runs starts, stops and runtime swaps of our llama-server one at a time, so they never race on its port or bin folder. */
function queueManagedLlama<T>(task: () => Promise<T>): Promise<T> {
  const run = managedLlamaQueue.then(task, task);
  managedLlamaQueue = run.catch(() => {});
  return run;
}

/** Aborted on app shutdown: ends the start in progress, and later starts never spawn. */
const managedLlamaShutdown = new AbortController();

export function stopManagedLlamaServer(): Promise<void> {
  return queueManagedLlama(() => stopManagedLlamaServerNow());
}

/** App shutdown: stops our server now, without waiting behind a slow start. */
export function shutdownManagedLlamaServer(): Promise<void> {
  managedLlamaShutdown.abort();
  return stopManagedLlamaServerNow();
}

/** With `onlyFromDir`, stops the recorded pid only if it runs a binary from that folder. */
async function stopManagedLlamaServerNow(onlyFromDir?: string): Promise<void> {
  const pidPath = managedLlamaPidFile();
  const raw = await readFile(pidPath, "utf8").catch(() => "");
  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 1 || !isPidAlive(pid)) {
    await rm(pidPath, { force: true }).catch(() => {});
    return;
  }
  // After a crash or reboot the pid may belong to another program: ours started before the file was written (ps rounds to whole seconds).
  const [identity, writtenAt] = await Promise.all([
    readProcessIdentity(pid),
    stat(pidPath)
      .then((s) => s.mtimeMs)
      .catch(() => null),
  ]);
  if (identity?.startedAt == null || writtenAt === null) return;
  if (identity.startedAt > writtenAt + 5_000) {
    await rm(pidPath, { force: true }).catch(() => {});
    return;
  }
  const command = identity.command?.replace(/^"/u, "") ?? "";
  if (onlyFromDir && !command.startsWith(onlyFromDir + sep)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    await rm(pidPath, { force: true }).catch(() => {});
    return;
  }
  if (!(await waitForPidExit(pid, 5_000))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    await waitForPidExit(pid, 2_000);
  }
  if (!isPidAlive(pid)) {
    await rm(pidPath, { force: true }).catch(() => {});
  }
}

let managedLlamaChild: ChildProcess | undefined;

function startManagedLlamaServer(signal?: AbortSignal): Promise<boolean> {
  const stop = managedLlamaShutdown.signal;
  return queueManagedLlama(() =>
    startManagedLlamaServerNow(signal ? AbortSignal.any([signal, stop]) : stop),
  );
}

async function startManagedLlamaServerNow(
  signal?: AbortSignal,
  ctxOverride?: number,
): Promise<boolean> {
  const modelsUrl = `http://127.0.0.1:${LLAMACPP_PORT}/v1/models`;
  if (signal?.aborted) return false;
  // Windows can bind a second router to the same port while the first is busy serving a model.
  // Check for a listener during the HTTP probe and give it the normal startup window if needed.
  const socket = connect({ host: "127.0.0.1", port: LLAMACPP_PORT });
  let listening = false;
  socket.once("connect", () => {
    listening = true;
    socket.destroy();
  });
  socket.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "ECONNRESET") listening = true;
  });
  const ready = await waitForUrlOk(modelsUrl, 500, signal).finally(() => socket.destroy());
  if (ready || signal?.aborted) return ready;
  if (listening) return waitForUrlOk(modelsUrl, 10_000, signal);
  const bin = findLlamaServerBinary();
  if (!bin) throw new Error("llama-server is not installed.");
  const modelsDir = managedLlamaModelsDir();
  await mkdir(modelsDir, { recursive: true });
  // Checks the abort and records the pid in the spawn's own tick, so a shutdown always finds the child.
  const spawnRouter = (args: string[]): ChildProcess | null => {
    if (signal?.aborted) return null;
    const child = spawn(bin, args, {
      cwd: dirname(bin),
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env: localEngineEnv(),
    });
    // The router forwards worker diagnostics on stdout. Keep no log text.
    child.stdout.resume();
    if ("unref" in child.stdout && typeof child.stdout.unref === "function") child.stdout.unref();
    managedLlamaChild = child;
    child.once("close", () => {
      if (managedLlamaChild === child) managedLlamaChild = undefined;
    });
    child.on("error", () => {});
    child.unref();
    if (child.pid) {
      try {
        writeFileSync(managedLlamaPidFile(), `${child.pid}\n`);
      } catch {}
    }
    return child;
  };
  const stopChild = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGTERM");
    } catch {}
    if (child.pid && !(await waitForPidExit(child.pid, 2_000))) {
      try {
        child.kill("SIGKILL");
      } catch {}
      await waitForPidExit(child.pid, 1_000);
    }
  };
  const ctxSize = String(ctxOverride ?? effectiveManagedLlamaCtx());
  const routerArgs = [
    "--models-dir",
    modelsDir,
    "--host",
    "127.0.0.1",
    "--port",
    String(LLAMACPP_PORT),
    "--ctx-size",
    ctxSize,
    "--parallel",
    "1",
    "--models-max",
    "1",
    "--jinja",
  ];
  const presetPath = managedLlamaPresetPath();
  // Recorded even if this binary rejects the preset, so a changed file restarts the router only once.
  await writeFile(managedLlamaPresetHashFile(), await managedPresetHash()).catch(() => {});
  if (existsSync(presetPath)) {
    const child = spawnRouter([...routerArgs, "--models-preset", presetPath]);
    if (!child) return false;
    if (await waitForUrlOk(modelsUrl, 10_000, signal, child)) return true;
    // An older llama-server without --models-preset: run without the preset models.
    await stopChild(child);
    if (signal?.aborted) {
      await rm(managedLlamaPidFile(), { force: true }).catch(() => {});
      return false;
    }
  }
  const routerChild = spawnRouter(routerArgs);
  if (!routerChild) return false;
  if (await waitForUrlOk(modelsUrl, 10_000, signal, routerChild)) return true;
  await stopChild(routerChild);
  if (signal?.aborted) {
    await rm(managedLlamaPidFile(), { force: true }).catch(() => {});
    return false;
  }
  // Fallback for older user-installed llama-server binaries without router mode.
  const ggufs = (await readdir(modelsDir).catch(() => [])).filter((f) =>
    f.toLowerCase().endsWith(".gguf"),
  );
  if (ggufs[0]) {
    const singleChild = spawnRouter([
      "-m",
      join(modelsDir, ggufs[0]),
      "--host",
      "127.0.0.1",
      "--port",
      String(LLAMACPP_PORT),
      "--ctx-size",
      ctxSize,
      "--parallel",
      "1",
      "--jinja",
    ]);
    if (singleChild) {
      if (await waitForUrlOk(modelsUrl, 10_000, signal, singleChild))
        return true;
      await stopChild(singleChild);
    }
  }
  await rm(managedLlamaPidFile(), { force: true }).catch(() => {});
  return false;
}

function llamaAssetCandidates(): Array<{ url: string; sha256: string; file: string }> {
  const base = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMACPP_RELEASE}`;
  const pick = (key: string) => {
    const entry = LLAMACPP_ASSETS[key];
    if (!entry) throw new Error(`Unsupported platform for automatic llama.cpp install: ${process.platform}/${process.arch}`);
    return { ...entry, url: `${base}/${entry.file}` };
  };
  if (process.platform === "darwin") {
    return [pick(process.arch === "arm64" ? "darwin-arm64" : "darwin-x64")];
  }
  if (process.platform === "linux") {
    if (process.arch === "arm64") return [pick("linux-arm64")];
    if (process.arch === "x64") return [pick("linux-x64")];
    throw new Error(`Unsupported Linux arch for automatic llama.cpp install: ${process.arch}`);
  }
  if (process.platform === "win32" && process.arch === "x64") {
    return [pick("win32-x64-vulkan"), pick("win32-x64-cpu")];
  }
  throw new Error(`Unsupported platform for automatic llama.cpp install: ${process.platform}/${process.arch}`);
}

export async function assertFreeDiskSpace(dirPath: string, requiredBytes: number): Promise<void> {
  await mkdir(dirPath, { recursive: true });
  const stats = await statfs(dirPath).catch(() => null);
  if (!stats) return;
  const availableBytes = Number(stats.bavail) * Number(stats.bsize);
  if (Number.isFinite(availableBytes) && availableBytes < requiredBytes) {
    const needGb = (requiredBytes / 1e9).toFixed(1);
    const haveGb = (availableBytes / 1e9).toFixed(1);
    throw new Error(`Not enough free disk space (need ~${needGb} GB, only ${haveGb} GB free).`);
  }
}

export async function streamToFile(
  url: string,
  destPath: string,
  options: {
    onPercent?: (percent: number | null, received: number, total: number) => void;
    signal?: AbortSignal;
    expectedSha256?: string;
  } = {},
): Promise<void> {
  const partPath = `${destPath}.part`;
  await mkdir(dirname(destPath), { recursive: true });
  const response = await fetch(url, {
    redirect: "follow",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (HTTP ${response.status})`);
  }
  const total = Number(response.headers.get("content-length") ?? 0);
  const hash = options.expectedSha256 ? createHash("sha256") : null;
  let received = 0;
  let lastReport = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash?.update(chunk);
      received += chunk.byteLength;
      const now = Date.now();
      if (options.onPercent && now - lastReport >= 150) {
        lastReport = now;
        options.onPercent(
          total > 0 ? Math.min(99, Math.round((received / total) * 100)) : null,
          received,
          total,
        );
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(response.body as never),
      meter,
      createWriteStream(partPath),
      ...(options.signal ? [{ signal: options.signal }] : []),
    );
    if (options.expectedSha256) {
      const actual = hash!.digest("hex");
      if (actual !== options.expectedSha256) {
        throw new Error(`Download checksum mismatch (expected ${options.expectedSha256.slice(0, 12)}, got ${actual.slice(0, 12)}).`);
      }
    }
    await rename(partPath, destPath);
    options.onPercent?.(100, received, total);
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function installLlamaAsset(
  asset: { url: string; sha256: string; file: string },
  onProgress: (p: LocalModelDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  const binDir = managedLlamaBinDir();
  await assertFreeDiskSpace(localModelsRoot(), 250_000_000);
  const archive = join(localModelsRoot(), asset.file.endsWith(".zip") ? "llama.zip" : "llama.tar.gz");
  onProgress({ stage: "starting_engine", percent: 0, detail: "Downloading llama.cpp runtime…" });
  await streamToFile(asset.url, archive, {
    expectedSha256: asset.sha256,
    onPercent: (percent) =>
      onProgress({ stage: "starting_engine", percent, detail: "Downloading llama.cpp runtime…" }),
    ...(signal ? { signal } : {}),
  });
  await queueManagedLlama(async () => {
    // Our server runs from binDir; Windows can't delete a running binary or its working folder.
    await stopManagedLlamaServerNow(binDir);
    await rm(binDir, { recursive: true, force: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (
          process.platform !== "win32" ||
          (error.code !== "EBUSY" && error.code !== "EPERM")
        )
          throw error;
        throw new Error(
          `Could not replace the llama.cpp runtime in ${binDir}: a running llama-server.exe still uses it. End llama-server.exe in Task Manager, or restart the computer, then try again.`,
        );
      },
    );
    await mkdir(binDir, { recursive: true });
    const tar =
      process.platform === "win32"
        ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
        : "/usr/bin/tar";
    await execFileAsync(tar, ["-xf", archive, "-C", binDir], {
      timeout: 60_000,
      windowsHide: true,
    });
  });
  await rm(archive, { force: true }).catch(() => {});
  const bin = findLlamaServerBinary();
  if (!bin) throw new Error("llama-server binary not found after extraction.");
  if (process.platform !== "win32") await chmod(bin, 0o755).catch(() => {});
  return bin;
}

async function ensureManagedLlamaBinary(
  onProgress: (p: LocalModelDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  const existing = findLlamaServerBinary();
  if (existing) return existing;
  const candidates = llamaAssetCandidates();
  return installLlamaAsset(candidates[0]!, onProgress, signal);
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][0-9A-Za-z]|\x1b[78]/gu, "");
}

/** SHA-256 of a file (a symlink's target), read as a stream. */
async function sha256OfFile(
  path: string,
  options: { signal?: AbortSignal; onPercent?: (percent: number) => void } = {},
): Promise<string> {
  const total = statSync(path).size;
  const hash = createHash("sha256");
  let done = 0;
  let lastReport = 0;
  for await (const chunk of createReadStream(path)) {
    options.signal?.throwIfAborted();
    hash.update(chunk as Buffer);
    done += (chunk as Buffer).byteLength;
    const now = Date.now();
    if (options.onPercent && total > 0 && now - lastReport >= 150) {
      lastReport = now;
      options.onPercent(Math.min(99, Math.round((done / total) * 100)));
    }
  }
  return hash.digest("hex");
}

/** True when the file's SHA-256 is the model's pin. An unreadable file does not match. */
async function fileMatchesPin(
  path: string,
  model: StarterLocalModel,
  report: (p: LocalModelDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const detail = `Checking ${model.displayName}…`;
  report({ stage: "downloading", percent: 0, detail });
  try {
    const hash = await sha256OfFile(path, {
      ...(signal ? { signal } : {}),
      onPercent: (percent) => report({ stage: "downloading", percent, detail }),
    });
    return hash === model.sha256;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

/** Downloads the model's GGUF at its pinned commit. `dest` appears only after the SHA-256 matches. */
async function downloadPinnedGguf(
  model: StarterLocalModel,
  dest: string,
  report: (p: LocalModelDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  await assertFreeDiskSpace(dirname(dest), Math.round(model.sizeGb * 1.1 * 1e9) + 500_000_000);
  const detail = `Downloading ${model.displayName} (${model.sizeGb} GB)…`;
  report({ stage: "downloading", percent: 0, detail });
  // streamToFile writes a .part file and renames it to `dest` only after the SHA-256 matches.
  await streamToFile(
    `https://huggingface.co/${model.hfRepo}/resolve/${model.revision}/${encodeURIComponent(model.ggufFile)}`,
    dest,
    {
      expectedSha256: model.sha256,
      onPercent: (percent, done, total) =>
        report({
          stage: "downloading",
          percent,
          detail,
          ...(total > 0 ? { bytes: { done, total } } : {}),
        }),
      ...(signal ? { signal } : {}),
    },
  );
}

/**
 * Puts the model's pinned GGUF in the managed models folder. A copy already there, or one in
 * LM Studio's folder, is used only when its SHA-256 matches; otherwise the pinned file replaces it.
 */
export async function ensurePinnedManagedGguf(
  model: StarterLocalModel,
  report: (p: LocalModelDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const dest = join(managedLlamaModelsDir(), model.ggufFile);
  if (existsSync(dest)) {
    if (await fileMatchesPin(dest, model, report, signal)) return;
  } else {
    const lmStudioCopy = findExistingLmStudioGguf(model.ggufFile);
    if (lmStudioCopy && (await fileMatchesPin(lmStudioCopy, model, report, signal))) {
      try {
        await mkdir(dirname(dest), { recursive: true });
        symlinkSync(lmStudioCopy, dest, "file");
        return;
      } catch {}
    }
  }
  await downloadPinnedGguf(model, dest, report, signal);
}

const OLLAMA_MODEL_LAYER = "application/vnd.ollama.image.model";
const OLLAMA_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";

/**
 * True for an Ollama on this computer, by loopback or one of its own IP addresses: only there can
 * Cloudroom read the files a pull stored. Host names are not resolved.
 */
function isLocalOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.replace(/^\[(.*)\]$/u, "$1");
    return (
      ["localhost", "::1", "::", "0.0.0.0"].includes(host) ||
      /^127\./u.test(host) ||
      Object.values(networkInterfaces()).some((list) =>
        list?.some((a) => a.address === host),
      )
    );
  } catch {
    return false;
  }
}

/**
 * True when Ollama stored the pull from pinned blobs only. Current Ollama links
 * `manifests-v2/...` to the manifest and writes a "downgrade anchor" in `manifests/...`: the same
 * manifest plus layers that name the stored manifest. Older Ollama writes only `manifests/...`.
 * Each manifest written since `since` must have one model layer, the pinned GGUF, a config and
 * other layers from `ollamaSha256`, and may name only manifests checked here. Older manifests
 * belong to another Ollama or an earlier pull, so they do not count.
 */
function ollamaPullIsPinned(model: StarterLocalModel, since: number): boolean {
  const tag = model.ollamaTag;
  const slash = tag.lastIndexOf("/");
  const colon = tag.lastIndexOf(":");
  const parts = colon > slash ? [...tag.slice(0, colon).split("/"), tag.slice(colon + 1)] : [];
  if (parts.length !== 4 || parts.some((part) => !part || part === "." || part === "..")) return false;
  const modelsDirs = process.env.OLLAMA_MODELS?.trim()
    ? [ollamaModelsDir()]
    : [ollamaModelsDir(), ...(process.platform === "linux" ? ["/usr/share/ollama/.ollama/models"] : [])];
  const fresh: Buffer[] = [];
  for (const modelsDir of modelsDirs) {
    for (const folder of ["manifests-v2", "manifests"]) {
      const file = join(modelsDir, folder, ...parts);
      let written: number;
      try {
        // A link's own time is when Ollama wrote it. Some file systems keep 2-second times.
        written = lstatSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (written < since - 2_000) continue;
      try {
        fresh.push(readFileSync(file));
      } catch {
        return false;
      }
    }
  }
  const allowed = new Set((model.ollamaSha256 ?? []).map((hash) => `sha256:${hash}`));
  const checked = new Set(fresh.map((bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`));
  return (
    fresh.length > 0 &&
    fresh.every((bytes) => {
      try {
        const manifest = JSON.parse(bytes.toString("utf8")) as {
          config?: { digest?: unknown };
          layers?: Array<{ mediaType?: unknown; digest?: unknown }>;
          manifests?: unknown;
        };
        const layers = Array.isArray(manifest.layers) ? manifest.layers : [];
        const weights = layers.filter((layer) => layer?.mediaType === OLLAMA_MODEL_LAYER);
        return (
          manifest.manifests === undefined &&
          weights.length === 1 &&
          weights[0]!.digest === `sha256:${model.sha256}` &&
          allowed.has(String(manifest.config?.digest)) &&
          layers.every(
            (layer) =>
              layer?.mediaType === OLLAMA_MODEL_LAYER ||
              allowed.has(String(layer?.digest)) ||
              (layer?.mediaType === OLLAMA_MANIFEST && checked.has(String(layer?.digest))),
          )
        );
      } catch {
        return false;
      }
    })
  );
}

/** Ollama tags a one-click pull stored before its check: hidden until a download checks or deletes them. */
function unverifiedOllamaTagsPath(): string {
  return join(localModelsRoot(), "ollama-unverified.json");
}

function isUnverifiedOllamaTag(tag: string): boolean {
  return readFallbackManifest(unverifiedOllamaTagsPath()).includes(tag.toLowerCase());
}

async function setUnverifiedOllamaTag(tag: string, unverified: boolean): Promise<void> {
  const path = unverifiedOllamaTagsPath();
  const tags = new Set(readFallbackManifest(path));
  if (unverified) tags.add(tag.toLowerCase());
  else tags.delete(tag.toLowerCase());
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify([...tags]), "utf8");
  await rename(tmp, path);
}

/** Deletes a model from Ollama. True when it is gone: deleted now, or not there. */
async function deleteOllamaModel(origin: string, tag: string): Promise<boolean> {
  try {
    const response = await fetch(`${origin}/api/delete`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: tag, name: tag }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok || response.status === 404;
  } catch {
    return false;
  }
}

/** LM Studio's key for the model file at `path` (relative to its models folder), from `lms ls --json`. */
async function lmStudioKeyForFile(lms: string, path: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(lms, ["ls", "--json"], {
      env: localEngineEnv(),
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    const models = JSON.parse(stdout) as Array<{ modelKey?: unknown; path?: unknown }>;
    const wanted = path.toLowerCase();
    const found = models.find(
      (m) => typeof m?.path === "string" && m.path.replace(/\\/gu, "/").toLowerCase() === wanted,
    );
    return typeof found?.modelKey === "string" && found.modelKey ? found.modelKey : null;
  } catch {
    return null;
  }
}

type DownloadLocalModelOptions = {
  engine?: DownloadableLocalEngineId;
  signal?: AbortSignal;
  onProgress?: (progress: LocalModelDownloadProgress) => void;
};

function isDefinitiveLmStudioLoadFailure(status: number, message: string): boolean {
  if (status === 429 || status === 503) return false;
  if (/out of memory|insufficient memory|busy|overloaded|try again/iu.test(message)) return false;
  return /no lm runtime|failed to load|unknown.*architecture|unsupported|cannot load|invalid model|model.*not found|gguf/iu.test(
    message,
  );
}

/**
 * `lms get` succeeds even when LM Studio has no runtime for the model's format,
 * so the first chat fails with "No LM Runtime found". Load the model once here.
 * Throws LocalModelLoadError(definitive=true) only for real incompatibility/load failures.
 */
async function assertLmStudioCanLoad(
  modelId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${lmStudioOrigin()}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
      }),
      signal: AbortSignal.any([
        AbortSignal.timeout(options.timeoutMs ?? 120_000),
        ...(options.signal ? [options.signal] : []),
      ]),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return;
    }
    throw new LocalModelLoadError("LM Studio is not reachable.", false);
  }
  if (response.ok) return;
  const text = await response.text().catch(() => "");
  let message = text;
  try {
    const parsed = JSON.parse(text) as { message?: string; error?: { message?: string } | string };
    const nested = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
    message = parsed.message ?? nested ?? text;
  } catch {
    // Not JSON: keep the raw text.
  }
  const runtimeMatch = message.match(
    /no lm runtime found(?: for model format ['"]?([a-z0-9._-]+)['"]?)?/iu,
  );
  const missingFormat = runtimeMatch ? (runtimeMatch[1]?.toLowerCase() ?? "gguf") : undefined;
  const definitive = Boolean(missingFormat) || isDefinitiveLmStudioLoadFailure(response.status, message);
  if (missingFormat) lmStudioRuntimeCache = null;
  if (definitive) {
    await markLocalModelUnusable("lmstudio", modelId, missingFormat);
  }
  throw new LocalModelLoadError(
    `LM Studio cannot run this model: ${message.slice(0, 200) || `HTTP ${response.status}`}`,
    definitive,
  );
}

function loadFailureHint(text: string): string | undefined {
  if (/out of (?:device )?memory|outofdevicememory|cannot allocate memory|bad allocation|requires more system memory|insufficient memory/iu.test(text)) {
    return "There is not enough memory. Close other models or choose a smaller model.";
  }
  if (/gguf_init.*(?:failed to read|invalid)|invalid (?:gguf|magic)|unexpected end of file/iu.test(text)) {
    return "The model file appears incomplete or damaged. Download it again.";
  }
  return undefined;
}

async function checkModelLoad(
  engine: "llamacpp" | "ollama",
  model: string,
  signal?: AbortSignal,
  port = LLAMACPP_PORT,
): Promise<void> {
  const llama = engine === "llamacpp";
  const name = ENGINE_DISPLAY_NAMES[engine];
  const output = llama && port === LLAMACPP_PORT ? managedLlamaChild?.stdout : null;
  let hint: string | undefined;
  let tail = "";
  const observe = (chunk: Buffer) => {
    if (hint) return;
    const text = tail + chunk.toString();
    hint = loadFailureHint(text);
    tail = text.slice(-256);
  };
  output?.on("data", observe);
  try {
    // The router acknowledges /models/load before loading. Tokenizing waits for
    // the selected worker without generating a reply. Ollama accepts an empty prompt.
    const url = llama ? `http://127.0.0.1:${port}/tokenize` : `${ollamaOrigin()}/api/generate`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(llama ? { model, content: "hi" } : { model, stream: false }),
      signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]),
    });
    const text = await response.text();
    if (response.ok) {
      try {
        const result = JSON.parse(text);
        if (llama ? Array.isArray(result?.tokens) : result?.done === true) return;
      } catch {
        throw new LocalModelLoadError(`${name} returned an invalid response while loading ${model}.`, false);
      }
    }
    hint ??= loadFailureHint(text);
    throw new LocalModelLoadError(
      hint ?? `${name} could not load ${model}. Check the model in ${name} or choose another model.`,
      false,
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof LocalModelLoadError) throw error;
    const timeout = error instanceof Error && error.name === "TimeoutError";
    throw new LocalModelLoadError(hint ?? (timeout
      ? `${name} did not finish loading ${model} within two minutes.`
      : `${name} disconnected while loading ${model}. Restart ${name} and try again.`), false);
  } finally {
    output?.off("data", observe);
  }
}

async function verifyLlamaLoad(model: string, signal?: AbortSignal): Promise<void> {
  const stop = managedLlamaShutdown.signal;
  const active = signal ? AbortSignal.any([signal, stop]) : stop;
  let receivedList = false;
  for (const port of [LLAMACPP_PORT, 8080]) {
    const list = await fetchJson<{ data?: { id: string; status?: { value?: string } }[] }>(
      `http://127.0.0.1:${port}/v1/models`, { timeoutMs: 2_000, signal: active },
    );
    active.throwIfAborted();
    if (!Array.isArray(list?.data)) continue;
    receivedList = true;
    const entry = list.data.find((item) => item.id === model);
    if (!entry) continue;
    // Standalone servers have already loaded their model and do not report router status.
    if (!entry.status?.value || entry.status.value === "loaded") return;
    // Our router holds one model. Leave switching to the actual prompt if another model is in use.
    if (list.data.some((item) => item.id !== model &&
      (item.status?.value === "loaded" || item.status?.value === "loading"))) return;
    let ctx = effectiveManagedLlamaCtx();
    for (;;) {
      try {
        return await checkModelLoad("llamacpp", model, active, port);
      } catch (error) {
        if (port !== LLAMACPP_PORT || !existsSync(managedLlamaPidFile()) || !isShrinkableLoadError(error)) throw error;
        const smaller = nextSmallerContext(ctx);
        if (!smaller) throw error;
        ctx = smaller;
        const restarted = await queueManagedLlama(async () => {
          await stopManagedLlamaServerNow();
          return startManagedLlamaServerNow(active, smaller);
        });
        if (!restarted) throw error;
        await saveManagedLlamaCtxCap(smaller);
      }
    }
  }
  throw new LocalModelLoadError(receivedList
    ? "llama.cpp no longer lists this model. Refresh the model list."
    : "Could not read the llama.cpp model list. Check that the server is running.", false);
}

/** Verifies an already-downloaded external engine model can actually load before selecting it. */
export async function verifyLocalModelLoadable(
  engine: LocalEngineId,
  modelId: string,
  options: { starter?: StarterLocalModel; signal?: AbortSignal } = {},
): Promise<void> {
  if (engine === "llamacpp") return verifyLlamaLoad(modelId, options.signal);
  if (engine === "lmstudio") {
    const raw = await probeLmStudioRaw(1_500);
    if (!raw.running) {
      throw new LocalModelLoadError("LM Studio is not running.", false);
    }
    const entry = raw.entries.find((item) => item.model.id === modelId);
    if (entry?.loaded) return;
    const runtimes = await probeLmStudioRuntimes(findLmsBinary());
    const format = (entry?.format ?? "gguf").toLowerCase();
    if (runtimes && ((format === "gguf" && !runtimes.gguf) || (format === "mlx" && !runtimes.mlx))) {
      await markLocalModelUnusable("lmstudio", modelId, format);
      throw new LocalModelLoadError(
        `LM Studio has no runtime installed for '${format}' models.`,
        true,
      );
    }
    await assertLmStudioCanLoad(modelId, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutMs: 20_000,
    });
    return;
  }
  if (engine === "ollama" && isUnverifiedOllamaTag(modelId)) {
    throw new LocalModelLoadError(`Cloudroom has not checked the files of ${modelId}.`, true);
  }
  if (engine === "ollama" && options.starter?.minOllamaVersion) {
    const origin = ollamaOrigin();
    const version = (await fetchJson<{ version?: string }>(`${origin}/api/version`, { timeoutMs: 1_500 }))?.version;
    if (version && version.localeCompare(options.starter.minOllamaVersion, "en", { numeric: true }) < 0) {
      throw new LocalModelLoadError(
        `Ollama ${version} is too old for ${options.starter.displayName}.`,
        true,
      );
    }
  }
  if (engine === "ollama" && options.starter) {
    await ensureOllamaContext(modelId, options.starter.contextWindow, options.signal);
  }
  if (engine === "ollama" && isLocalOrigin(ollamaOrigin())) {
    let ctx = options.starter?.contextWindow ?? defaultOllamaContextWindow();
    for (;;) {
      try {
        await checkModelLoad("ollama", modelId, options.signal);
        return;
      } catch (error) {
        if (!isShrinkableLoadError(error)) throw error;
        const smaller = nextSmallerContext(ctx);
        if (!smaller) throw error;
        ctx = smaller;
        await ensureOllamaContext(modelId, smaller, options.signal, true);
        ensuredOllamaContextModels.add(modelId);
      }
    }
  }
}

/** Downloads with the chosen engine; if Ollama or LM Studio fails, retries once on the built-in llama.cpp. */
export async function downloadLocalModel(
  model: StarterLocalModel,
  options: DownloadLocalModelOptions = {},
): Promise<{ engine: DownloadableLocalEngineId; modelId: string }> {
  const engine = options.engine ?? (await detectLocalInference()).preferredDownloadEngine;
  try {
    return await downloadWithEngine(model, engine, options);
  } catch (error) {
    if (engine === "llamacpp" || options.signal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    options.onProgress?.({
      stage: "downloading",
      percent: 0,
      detail: `${reason.slice(0, 120)} Switching to the built-in engine…`,
    });
    return downloadWithEngine(model, "llamacpp", options);
  }
}

async function downloadWithEngine(
  model: StarterLocalModel,
  engine: DownloadableLocalEngineId,
  options: DownloadLocalModelOptions,
): Promise<{ engine: DownloadableLocalEngineId; modelId: string }> {
  const report = options.onProgress ?? (() => {});
  // Every engine checks the files it gets against the entry's pins.
  if (!isValidStarterLocalModel(model)) {
    throw new Error("Invalid starter model metadata.");
  }

  if (engine === "ollama") {
    report({ stage: "starting_engine", percent: null, detail: "Starting Ollama…" });
    const started = await startLocalEngine("ollama", options.signal);
    if (!started) throw new Error("Could not start Ollama.");
    const origin = ollamaOrigin();
    const version = (await fetchJson<{ version?: string }>(`${origin}/api/version`, { timeoutMs: 1_500 }))?.version;
    if (
      model.minOllamaVersion &&
      version &&
      version.localeCompare(model.minOllamaVersion, "en", { numeric: true }) < 0
    ) {
      throw new Error(`Ollama ${version} is too old for ${model.displayName}.`);
    }
    // Hugging Face serves Ollama the repo's main branch, so Cloudroom checks the files a pull
    // stored. It can read them only for an Ollama on this computer. It never pulls over a model
    // the user has, so a pull that fails the check can be deleted without touching their models.
    if (!isLocalOrigin(origin)) {
      throw new Error("Ollama runs on another computer, so Cloudroom cannot check the model's files.");
    }
    const listed = await fetchJson<{ models?: Array<{ name?: string; model?: string }> }>(
      `${origin}/api/tags`,
      { timeoutMs: 5_000 },
    );
    if (!listed || !Array.isArray(listed.models)) throw new Error("Ollama did not list its models.");
    const wanted = model.ollamaTag.toLowerCase();
    // A model the user already has is used as it is, like "Use" does. One that an earlier pull
    // left unchecked is not the user's: it is pulled and checked again.
    if (
      !listed.models.some((m) => (m.name ?? m.model ?? "").toLowerCase() === wanted) ||
      isUnverifiedOllamaTag(model.ollamaTag)
    ) {
      // Recorded first, so a crash or a failed delete leaves the pull hidden, never trusted.
      await setUnverifiedOllamaTag(model.ollamaTag, true);
      const pullStarted = Date.now();
      let pinned = false;
      try {
        report({ stage: "downloading", percent: 0, detail: `Pulling ${model.ollamaTag}…` });
        const res = await fetch(`${origin}/api/pull`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: model.ollamaTag, stream: true }),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!res.ok || !res.body) throw new Error(`Ollama pull failed (HTTP ${res.status})`);
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of Readable.fromWeb(res.body as never)) {
          buffer += decoder.decode(chunk as Uint8Array, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const evt = JSON.parse(line) as {
              status?: string;
              completed?: number;
              total?: number;
              error?: string;
            };
            if (evt.error) throw new Error(evt.error);
            const percent =
              typeof evt.completed === "number" && typeof evt.total === "number" && evt.total > 0
                ? Math.min(99, Math.round((evt.completed / evt.total) * 100))
                : null;
            report({
              stage: "downloading",
              percent,
              detail: evt.status ? `${model.displayName}: ${evt.status}` : `Pulling ${model.displayName}…`,
              ...(percent !== null ? { bytes: { done: evt.completed!, total: evt.total! } } : {}),
            });
          }
        }
        pinned = ollamaPullIsPinned(model, pullStarted);
        if (!pinned) throw new Error(`Ollama's copy of ${model.displayName} does not match its pinned files.`);
      } finally {
        // Whatever this pull stored is Cloudroom's: the tag was not there, or was left unchecked.
        if (pinned || (await deleteOllamaModel(origin, model.ollamaTag))) {
          await setUnverifiedOllamaTag(model.ollamaTag, false).catch(() => {});
        }
      }
    }
    await ensureOllamaContext(model.ollamaTag, model.contextWindow, options.signal);
    report({ stage: "downloading", percent: 100, detail: `${model.displayName} ready` });
    return { engine: "ollama", modelId: model.ollamaTag };
  }

  if (engine === "lmstudio") {
    const lms = findLmsBinary();
    if (!lms) throw new Error("LM Studio CLI (lms) is not installed.");
    report({ stage: "starting_engine", percent: null, detail: "Starting LM Studio…" });
    const started = await startLocalEngine("lmstudio", options.signal);
    if (!started) throw new Error("Could not start LM Studio.");
    const runtimes = await probeLmStudioRuntimes(lms);
    if (runtimes && !runtimes.gguf) {
      throw new LocalModelLoadError("LM Studio has no GGUF runtime installed.", true);
    }
    // `lms get` would download the repo's main branch, so Cloudroom downloads the pinned file and
    // puts it where `lms import` would. A different file already there stays as it is.
    const path = `${model.hfRepo}/${model.ggufFile}`;
    const dest = join(lmStudioModelsDir(), ...path.split("/"));
    if (!existsSync(dest)) {
      await downloadPinnedGguf(model, dest, report, options.signal);
    } else if (!(await fileMatchesPin(dest, model, report, options.signal))) {
      throw new Error(`LM Studio already has another copy of ${model.displayName}.`);
    }
    // Load the model LM Studio made from this exact file. It may need a moment to list it.
    let modelId: string | null = null;
    for (let attempt = 0; attempt < 10 && !modelId; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1_000));
      options.signal?.throwIfAborted();
      modelId = await lmStudioKeyForFile(lms, path);
    }
    if (!modelId) throw new Error(`LM Studio does not list ${model.displayName}.`);
    report({ stage: "downloading", percent: 99, detail: `Checking LM Studio can run ${model.displayName}…` });
    await assertLmStudioCanLoad(modelId, options.signal ? { signal: options.signal } : {});
    report({ stage: "downloading", percent: 100, detail: `${model.displayName} ready` });
    return { engine: "lmstudio", modelId };
  }

  // Default zero-dependency path: llama.cpp binary + direct Hugging Face GGUF stream.
  await ensureManagedLlamaBinary(report, options.signal);
  await ensurePinnedManagedGguf(model, report, options.signal);
  report({ stage: "starting_engine", percent: 100, detail: "Starting local model server…" });
  let started = await startManagedLlamaServer(options.signal);
  // Windows Vulkan fallback to CPU build when GPU driver lacks Vulkan support.
  if (!started && process.platform === "win32") {
    const fallback = llamaAssetCandidates()[1];
    if (fallback) {
      await installLlamaAsset(fallback, report, options.signal);
      started = await startManagedLlamaServer(options.signal);
    }
  }
  if (!started) throw new Error("Could not start local llama.cpp server.");
  // A running server only lists a new file after a rescan; a restart always rescans.
  const origin = `http://127.0.0.1:${LLAMACPP_PORT}`;
  const baseName = model.ggufFile.replace(/\.gguf$/iu, "").toLowerCase();
  const findModel = async () => {
    await fetchJson(`${origin}/v1/models?reload=1`, { timeoutMs: 5_000 });
    const listed = await probeOpenAiLocal(origin, "llamacpp", "llamacpp", 1_500);
    return listed.models.find((m) => m.id.toLowerCase().includes(baseName));
  };
  let matched = await findModel();
  if (!matched) {
    await stopManagedLlamaServer();
    for (let i = 0; i < 25 && (await fetchJson(`${origin}/v1/models`, { timeoutMs: 500 })); i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
    await startManagedLlamaServer(options.signal);
    matched = await findModel();
  }
  if (!matched) {
    throw new Error(`${model.displayName} downloaded, but the local server does not list it. Restart Cloudroom and try again.`);
  }
  return { engine: "llamacpp", modelId: matched.id };
}

// ---- Hermes ~/.hermes/config.yaml local provider sync & Cloud stripping ----

function yamlScalar(value: string): string {
  return /^[a-zA-Z0-9._:/-]+$/u.test(value) ? value : JSON.stringify(value);
}

function buildManagedHermesEntries(
  detection: LocalInferenceState,
  existingKeys: ReadonlySet<string>,
  indent: number,
): string {
  const pad = " ".repeat(indent);
  const byEngine = new Map<LocalEngineId, DetectedLocalModel[]>();
  for (const model of detection.models) {
    const list = byEngine.get(model.engine) ?? [];
    list.push(model);
    byEngine.set(model.engine, list);
  }
  const lines: string[] = [];
  for (const [engine, models] of byEngine) {
    if (models.length === 0 || existingKeys.has(engine)) continue;
    const first = models[0]!;
    lines.push(`${pad}${engine}:`);
    lines.push(`${pad}${pad}name: ${engine}`);
    lines.push(`${pad}${pad}base_url: ${yamlScalar(first.baseUrl)}`);
    lines.push(`${pad}${pad}api_key: ${yamlScalar(first.apiKey)}`);
    lines.push(`${pad}${pad}discover_models: true`);
    lines.push(`${pad}${pad}models:`);
    for (const m of models.slice(0, 50)) {
      // Hermes otherwise trusts /v1/models' context_length, which llama.cpp sets to the trained size (#4279).
      // Ollama and LM Studio windows change per load, and Hermes reads those live. Below Hermes' floor,
      // only a server the user runs gets it: Hermes then says how to restart it, which ours can't be.
      const managed = m.baseUrl === `http://127.0.0.1:${LLAMACPP_PORT}/v1`;
      if (m.runtimeContext && (!managed || m.contextWindow >= HERMES_MIN_CONTEXT)) {
        lines.push(`${pad}${pad}${pad}- id: ${yamlScalar(m.id)}`);
        lines.push(`${pad}${pad}${pad}  context_length: ${m.contextWindow}`);
      } else {
        lines.push(`${pad}${pad}${pad}- ${yamlScalar(m.id)}`);
      }
    }
  }
  if (lines.length === 0) return "";
  return [
    `${pad}${HERMES_LOCAL_START}`,
    ...lines,
    `${pad}${HERMES_LOCAL_END}`,
  ].join("\n");
}

function removeManagedBlock(yaml: string): string {
  const lines = yaml.split(/\r?\n/u);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (line.trim() === HERMES_LOCAL_START) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line.trim() === HERMES_LOCAL_END) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Indent of the keys under top-level `providers:` (YAML fixes it at the first key), or 2 when it has none. */
function providersChildIndent(lines: readonly string[]): number {
  let inProviders = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) inProviders = /^providers\s*:/u.test(trimmed);
    else if (inProviders) return indent;
  }
  return 2;
}

function findExistingProviderKeys(yaml: string): Set<string> {
  const keys = new Set<string>();
  const lines = yaml.split(/\r?\n/u);
  const childIndent = providersChildIndent(lines);
  let inProviders = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inProviders = /^providers\s*:/u.test(trimmed);
      continue;
    }
    if (inProviders && indent === childIndent) {
      const m = trimmed.match(/^(["']?)([a-zA-Z0-9_.-]+)\1\s*:/u);
      if (m?.[2]) keys.add(m[2].toLowerCase());
    }
  }
  return keys;
}

/**
 * Keeps detected local engines visible in Hermes ACP (`explicit_only=True`) by maintaining a
 * delimited block under `providers:` in `~/.hermes/config.yaml`. Never overwrites cloud `model:`
 * settings or user-configured entries.
 */
export async function syncHermesLocalProvidersConfig(
  detection?: LocalInferenceState,
  configPath = findCliExecutable("hermes") ? join(hermesHome(), "config.yaml") : undefined,
): Promise<boolean> {
  if (!configPath) return false;
  detection ??= await detectLocalInference({ autoStartManaged: true });
  const dir = dirname(configPath);
  if (!existsSync(dir)) {
    if (detection.models.length === 0) return false;
    await mkdir(dir, { recursive: true });
  }
  const targetPath = existsSync(configPath)
    ? await realpath(configPath).catch(() => configPath)
    : configPath;
  const existing = existsSync(targetPath)
    ? await readFile(targetPath, "utf8").catch(() => "")
    : "";
  const cleaned = removeManagedBlock(existing);
  const userKeys = findExistingProviderKeys(cleaned);
  const block = buildManagedHermesEntries(
    detection,
    userKeys,
    providersChildIndent(cleaned.split(/\r?\n/u)),
  );

  let next: string;
  if (!block) {
    next = cleaned.replace(/(?:^|\n)providers\s*:\s*(?=\n[^\s]|\n*$)/u, "\n").trimEnd();
    if (next) next += "\n";
  } else {
    const lines = cleaned.split(/\r?\n/u);
    const providersIdx = lines.findIndex((line) => /^providers\s*:\s*(\{\s*\})?\s*(#.*)?$/u.test(line));
    if (providersIdx !== -1) {
      if (/\{\s*\}/u.test(lines[providersIdx]!)) {
        lines[providersIdx] = "providers:";
      }
      let insertAt = providersIdx + 1;
      while (insertAt < lines.length) {
        const line = lines[insertAt]!;
        if (line.trim().length === 0 || /^\s/u.test(line)) {
          insertAt += 1;
        } else {
          break;
        }
      }
      while (insertAt > providersIdx + 1 && lines[insertAt - 1]!.trim().length === 0) {
        insertAt -= 1;
      }
      lines.splice(insertAt, 0, block);
      next = lines.join("\n");
    } else {
      const prefix = cleaned.trimEnd();
      next = `${prefix ? `${prefix}\n\n` : ""}providers:\n${block}\n`;
    }
  }

  if (next === existing) return false;
  const tmp = `${targetPath}.cloudroom.tmp`;
  await writeFile(tmp, next, { mode: 0o600 });
  await rename(tmp, targetPath);
  return true;
}

/**
 * Strips Cloudroom's local-model provider blocks and any localhost/local-only provider entries
 * before copying `~/.hermes/config.yaml` to Cloud sandboxes so Core preflight never breaks.
 */
export function stripLocalHermesConfigYaml(yaml: string): string {
  const withoutManaged = removeManagedBlock(yaml);
  const lines = withoutManaged.split(/\r?\n/u);
  const childIndent = providersChildIndent(lines);
  const out: string[] = [];
  let section: "root" | "providers" | "model" = "root";
  let skipProviderBlock = false;
  let bufferedProviderLines: string[] = [];
  let bufferedProviderHasLocalUrl = false;

  const flushProviderBuffer = () => {
    if (bufferedProviderLines.length > 0 && !bufferedProviderHasLocalUrl) {
      out.push(...bufferedProviderLines);
    }
    bufferedProviderLines = [];
    bufferedProviderHasLocalUrl = false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (indent === 0 && trimmed.length > 0 && !trimmed.startsWith("#")) {
      flushProviderBuffer();
      skipProviderBlock = false;
      if (/^providers\s*:/u.test(trimmed)) section = "providers";
      else if (/^model\s*:/u.test(trimmed)) section = "model";
      else section = "root";
      out.push(line);
      continue;
    }

    if (section === "providers") {
      if (
        indent === childIndent &&
        !trimmed.startsWith("#") &&
        trimmed.includes(":")
      ) {
        flushProviderBuffer();
        const key = trimmed.split(":")[0]?.trim().replace(/^['"]|['"]$/gu, "") ?? "";
        skipProviderBlock = isLocalProviderId(key);
        if (!skipProviderBlock) bufferedProviderLines.push(line);
        continue;
      }
      if (skipProviderBlock) continue;
      if (bufferedProviderLines.length > 0) {
        if (/^base_url\s*:/iu.test(trimmed)) {
          const val = trimmed.slice(trimmed.indexOf(":") + 1).trim().replace(/^['"]|['"]$/gu, "");
          if (isLocalBaseUrl(val)) bufferedProviderHasLocalUrl = true;
        }
        bufferedProviderLines.push(line);
        continue;
      }
    }

    if (section === "model" && indent > 0 && !trimmed.startsWith("#")) {
      if (/^provider\s*:/iu.test(trimmed)) {
        const val = trimmed.slice(trimmed.indexOf(":") + 1).trim().replace(/^['"]|['"]$/gu, "");
        if (isLocalProviderId(val)) continue;
      }
      if (/^base_url\s*:/iu.test(trimmed)) {
        const val = trimmed.slice(trimmed.indexOf(":") + 1).trim().replace(/^['"]|['"]$/gu, "");
        if (isLocalBaseUrl(val)) continue;
      }
    }

    out.push(line);
  }
  flushProviderBuffer();
  return out.join("\n").replace(/\n{3,}/gu, "\n\n").trimEnd() + "\n";
}

export function resolveLocalModelsDir(): string {
  return resolve(localModelsRoot());
}
