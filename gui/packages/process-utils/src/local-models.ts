import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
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
} from "node:fs";
import { chmod, mkdir, readFile, readdir, realpath, rename, rm, statfs, writeFile } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { hermesHome } from "./windows.js";

const execFileAsync = promisify(execFile);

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
const LLAMACPP_RELEASE = "b13019";
const HERMES_LOCAL_START = "  # cloudroom-local-start";
const HERMES_LOCAL_END = "  # cloudroom-local-end";

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/u;
const SAFE_GGUF_RE = /^[A-Za-z0-9._-]+\.gguf$/iu;
const SAFE_HF_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;
const SAFE_OLLAMA_TAG_RE = /^[A-Za-z0-9._:/-]+$/u;
const REASONING_NAME_RE = /r1|qwq|qwen[34]|think|reasoning/iu;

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
  },
];

export function isLocalProviderId(providerId: string | null | undefined): boolean {
  if (!providerId) return false;
  const normalized = providerId.trim().toLowerCase();
  if (LOCAL_PROVIDER_IDS.has(normalized)) return true;
  const head = normalized.split(/[:/]/u)[0] ?? "";
  return LOCAL_PROVIDER_IDS.has(head);
}

export function isLocalBaseUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url.includes("://") ? url : `http://${url}`);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]" ||
      host.startsWith("127.") ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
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

function findOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const rawPath = env.PATH ?? env.Path ?? "";
  const extraDirs =
    process.platform === "darwin"
      ? ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin")]
      : process.platform === "linux"
        ? ["/usr/local/bin", join(homedir(), ".local/bin")]
        : [];
  const dirs = [...rawPath.split(delimiter), ...extraDirs];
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

function lmStudioModelsDir(): string {
  return join(homedir(), ".lmstudio", "models");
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

async function writeFallbackManifest(manifestPath: string, names: readonly string[]): Promise<void> {
  try {
    await mkdir(dirname(manifestPath), { recursive: true });
    const tmp = `${manifestPath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify([...new Set(names)]), "utf8");
    await rename(tmp, manifestPath);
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
  const withScheme = /^https?:\/\//iu.test(raw) ? raw : `http://${raw}`;
  return withScheme.replace(/\/+$/u, "");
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

function defaultOllamaContextWindow(): number {
  const configured = Number(process.env.OLLAMA_CONTEXT_LENGTH);
  return Number.isFinite(configured) && configured >= 2048
    ? Math.min(configured, 262144)
    : MANAGED_LLAMACPP_CTX;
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
  const maxTokens = Math.min(16384, Math.max(4096, Math.floor(contextWindow / 4)));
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
            registry.name === "registry.ollama.ai"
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
  if (Number(/^num_ctx\s+(\d+)/mu.exec(params)?.[1]) >= numCtx) return;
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
    await markLocalModelUnusable("ollama", modelId);
    throw new LocalModelLoadError(`Ollama could not set the context size of ${modelId}.`, true);
  }
}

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
  const tags = await fetchJson<{ models?: Array<{ name?: string; model?: string }> }>(
    `${origin}/api/tags`,
    { timeoutMs },
  );
  if (!tags || !Array.isArray(tags.models)) {
    const models = canStartOllama()
      ? listOllamaManifestModels(join(ollamaModelsDir(), "manifests"), baseUrl, unusable)
      : [];
    return { running: false, baseUrl, models };
  }
  const names = tags.models
    .map((m) => (typeof m.name === "string" ? m.name : typeof m.model === "string" ? m.model : ""))
    .filter(
      (name) =>
        name.length > 0 &&
        !isEmbeddingModelName(name) &&
        !unusable.models[unusableModelKey("ollama", name)],
    )
    .slice(0, 24);

  const ps = await fetchJson<{ models?: Array<{ name?: string; model?: string; context_length?: number }> }>(
    `${origin}/api/ps`,
    { timeoutMs },
  );
  const liveCtxByName = new Map<string, number>();
  for (const m of ps?.models ?? []) {
    const key = m.name ?? m.model;
    if (key && typeof m.context_length === "number" && m.context_length >= 2048) {
      liveCtxByName.set(key, m.context_length);
    }
  }
  const defaultOllamaCap = defaultOllamaContextWindow();

  const inspected = await Promise.all(
    names.map(async (name): Promise<DetectedLocalModel | null> => {
      const info = await fetchJson<{
        capabilities?: string[];
        model_info?: Record<string, unknown>;
        parameters?: string;
      }>(`${origin}/api/show`, {
        method: "POST",
        body: { name },
        timeoutMs: Math.max(timeoutMs, 450),
      });
      const caps = Array.isArray(info?.capabilities)
        ? info.capabilities.map((c) => c.toLowerCase())
        : [];
      if (caps.includes("embedding") && !caps.includes("completion")) return null;
      const trainedCtx = ollamaTrainedCtx(info?.model_info);
      // A model's own num_ctx wins: Ollama reloads the model with it on the next request,
      // capped at the trained size.
      const numCtx = Number(/^num_ctx\s+(\d+)/mu.exec(info?.parameters ?? "")?.[1]);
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
        maxTokens: Math.min(16384, Math.max(4096, Math.floor(contextWindow / 4))),
        reasoning: caps.includes("thinking") || REASONING_NAME_RE.test(name),
        vision: caps.includes("vision"),
        tools: caps.length === 0 || caps.includes("tools"),
      };
    }),
  );
  return {
    running: true,
    baseUrl,
    models: inspected.filter((m): m is DetectedLocalModel => m !== null),
  };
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
  const origin = "http://127.0.0.1:1234";
  const baseUrl = `${origin}/v1`;
  interface LmStudioEntry {
    key?: string;
    id?: string;
    display_name?: string;
    type?: string;
    format?: string;
    loaded_instances?: unknown[];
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
      const contextWindow =
        typeof item.max_context_length === "number" && item.max_context_length >= 2048
          ? Math.min(item.max_context_length, 262144)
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
          maxTokens: Math.min(16384, Math.max(4096, Math.floor(contextWindow / 4))),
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
        maxTokens: 8192,
        reasoning: REASONING_NAME_RE.test(id),
        vision: false,
        tools: true,
      },
    }));
  return { running: true, baseUrl, entries: probed };
}

async function probeLmStudio(timeoutMs: number): Promise<{
  running: boolean;
  baseUrl: string;
  models: DetectedLocalModel[];
}> {
  const raw = await probeLmStudioRaw(timeoutMs);
  return {
    running: raw.running,
    baseUrl: raw.baseUrl,
    models: raw.entries.map((entry) => entry.model),
  };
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
      meta?: { n_ctx_train?: number };
      architecture?: { input_modalities?: string[] };
    }>;
  }>(`${baseUrl}/models`, { timeoutMs });
  if (!payload || !Array.isArray(payload.data)) {
    return { running: false, baseUrl, models: [] };
  }
  const models: DetectedLocalModel[] = [];
  for (const item of payload.data) {
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || isEmbeddingModelName(id)) continue;
    const detectedEngine: LocalEngineId =
      engine === "vllm" && typeof item.owned_by === "string" && /mlx/iu.test(item.owned_by)
        ? "mlx"
        : engine;
    const rawCtx = item.meta?.n_ctx_train ?? item.context_length;
    const isManagedLlama = origin === `http://127.0.0.1:${LLAMACPP_PORT}`;
    const trainedCtx =
      typeof rawCtx === "number" && rawCtx >= 2048 ? Math.min(rawCtx, 262144) : MANAGED_LLAMACPP_CTX;
    const contextWindow = isManagedLlama
      ? Math.min(trainedCtx, MANAGED_LLAMACPP_CTX)
      : trainedCtx;
    const modalities = item.architecture?.input_modalities;
    const hasVisionModality = Array.isArray(modalities) && modalities.includes("image");
    models.push({
      id,
      name: resolveLocalModelDisplayName(id),
      engine: detectedEngine,
      baseUrl,
      apiKey,
      contextWindow,
      maxTokens: Math.min(16384, Math.max(4096, Math.floor(contextWindow / 4))),
      reasoning: REASONING_NAME_RE.test(id),
      vision: hasVisionModality || /vl|vision/iu.test(id),
      tools: true,
    });
  }
  return { running: true, baseUrl, models };
}

export async function detectLocalInference(options?: {
  timeoutMs?: number;
  autoStartManaged?: boolean;
  /** Only the server process should pass true, so bridges/plugins stay read-only. */
  syncLmStudioFallbacks?: boolean;
}): Promise<LocalInferenceState> {
  const timeoutMs = options?.timeoutMs ?? 450;
  const unusable = readUnusableLocalRecord();
  const lmsCli = findLmsBinary();
  let [ollama, lmstudioRaw, llamaManaged, llama8080, vllm8000] = await Promise.all([
    probeOllama(timeoutMs, unusable),
    probeLmStudioRaw(timeoutMs),
    probeOpenAiLocal(`http://127.0.0.1:${LLAMACPP_PORT}`, "llamacpp", "llamacpp", timeoutMs),
    probeOpenAiLocal("http://127.0.0.1:8080", "llamacpp", "llamacpp", timeoutMs),
    probeOpenAiLocal("http://127.0.0.1:8000", "vllm", "local", timeoutMs),
  ]);
  // Only run `lms runtime ls` when LM Studio is already listening on 1234 — running `lms`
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
  if (
    options?.autoStartManaged &&
    !llamaManaged.running &&
    hasManagedGgufFiles() &&
    findLlamaServerBinary() !== null
  ) {
    const started = await ensureManagedLlamaRunning().catch(() => false);
    if (started) {
      llamaManaged = await probeOpenAiLocal(
        `http://127.0.0.1:${LLAMACPP_PORT}`,
        "llamacpp",
        "llamacpp",
        Math.max(timeoutMs, 1_000),
      );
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
  const llamaModels = [...llamaManaged.models];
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

  const models = [
    ...ollama.models,
    ...lmstudio.models,
    ...llamaModels,
    ...vllm8000.models,
  ];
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
    SAFE_GGUF_RE.test(m.ggufFile)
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
    throw new Error(`Could not start ${ENGINE_DISPLAY_NAMES[engine]}.`);
  }
  return engine;
}

async function startLocalEngineUncached(
  engine: DownloadableLocalEngineId,
  signal?: AbortSignal,
): Promise<boolean> {
  if (engine === "ollama") {
    const origin = ollamaOrigin();
    if (await waitForUrlOk(`${origin}/api/tags`, 500, signal)) return true;
    const bin = findOnPath("ollama");
    if (bin) {
      const child = spawn(bin, ["serve"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...process.env,
          OLLAMA_CONTEXT_LENGTH: process.env.OLLAMA_CONTEXT_LENGTH || String(MANAGED_LLAMACPP_CTX),
        },
      });
      child.unref();
    } else if (process.platform === "darwin" && existsSync("/Applications/Ollama.app")) {
      const child = spawn("open", ["-a", "Ollama"], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      throw new Error("Ollama is not installed.");
    }
    return waitForUrlOk(`${origin}/api/tags`, 10_000, signal);
  }
  if (engine === "lmstudio") {
    if (await waitForUrlOk("http://127.0.0.1:1234/v1/models", 500, signal)) return true;
    await clearLmStudioUnusable();
    const lms = findLmsBinary();
    if (!lms) throw new Error("LM Studio CLI (lms) is not installed.");
    await execFileAsync(lms, ["server", "start"], { timeout: 15_000, windowsHide: true });
    return waitForUrlOk("http://127.0.0.1:1234/v1/models", 8_000, signal);
  }
  if (await waitForUrlOk(`http://127.0.0.1:${LLAMACPP_PORT}/v1/models`, 500, signal)) return true;
  if (await waitForUrlOk("http://127.0.0.1:8080/v1/models", 300, signal)) return true;
  return startManagedLlamaServer(signal);
}

export async function startLocalEngine(
  engine: DownloadableLocalEngineId,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal) return startLocalEngineUncached(engine, signal);
  let pending = engineStartInFlight.get(engine);
  if (!pending) {
    pending = startLocalEngineUncached(engine).finally(() => {
      engineStartInFlight.delete(engine);
    });
    engineStartInFlight.set(engine, pending);
  }
  return pending;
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

export async function stopManagedLlamaServer(): Promise<void> {
  const pidPath = managedLlamaPidFile();
  const raw = await readFile(pidPath, "utf8").catch(() => "");
  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 1) {
    await rm(pidPath, { force: true }).catch(() => {});
    return;
  }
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

async function startManagedLlamaServer(signal?: AbortSignal): Promise<boolean> {
  const modelsUrl = `http://127.0.0.1:${LLAMACPP_PORT}/v1/models`;
  if (await waitForUrlOk(modelsUrl, 500, signal)) return true;
  if (signal?.aborted) return false;
  const bin = findLlamaServerBinary();
  if (!bin) throw new Error("llama-server is not installed.");
  const modelsDir = managedLlamaModelsDir();
  await mkdir(modelsDir, { recursive: true });
  const spawnRouter = async (args: string[]) => {
    const child = spawn(bin, args, {
      cwd: dirname(bin),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    if (child.pid) {
      await writeFile(managedLlamaPidFile(), `${child.pid}\n`).catch(() => {});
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
  const routerArgs = [
    "--models-dir",
    modelsDir,
    "--host",
    "127.0.0.1",
    "--port",
    String(LLAMACPP_PORT),
    "--ctx-size",
    String(MANAGED_LLAMACPP_CTX),
    "--models-max",
    "1",
    "--jinja",
  ];
  const presetPath = managedLlamaPresetPath();
  // Recorded even if this binary rejects the preset, so a changed file restarts the router only once.
  await writeFile(managedLlamaPresetHashFile(), await managedPresetHash()).catch(() => {});
  if (existsSync(presetPath)) {
    const child = await spawnRouter([...routerArgs, "--models-preset", presetPath]);
    if (await waitForUrlOk(modelsUrl, 10_000, signal, child)) return true;
    // An older llama-server without --models-preset: run without the preset models.
    await stopChild(child);
    if (signal?.aborted) {
      await rm(managedLlamaPidFile(), { force: true }).catch(() => {});
      return false;
    }
  }
  const routerChild = await spawnRouter(routerArgs);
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
    const singleChild = await spawnRouter([
      "-m",
      join(modelsDir, ggufs[0]),
      "--host",
      "127.0.0.1",
      "--port",
      String(LLAMACPP_PORT),
      "--ctx-size",
      String(MANAGED_LLAMACPP_CTX),
      "--jinja",
    ]);
    if (await waitForUrlOk(modelsUrl, 10_000, signal, singleChild)) return true;
    await stopChild(singleChild);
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
  await rm(binDir, { recursive: true, force: true });
  await mkdir(binDir, { recursive: true });
  const tar =
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "/usr/bin/tar";
  await execFileAsync(tar, ["-xf", archive, "-C", binDir], { timeout: 60_000, windowsHide: true });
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

function lmStudioDownloadTarget(model: StarterLocalModel): string {
  if (model.lmstudioId) return model.lmstudioId;
  return `https://huggingface.co/${model.hfRepo}/blob/main/${encodeURIComponent(model.ggufFile)}`;
}

async function runLmsGet(
  lms: string,
  target: string,
  options: {
    signal?: AbortSignal;
    onPercent?: (percent: number) => void;
  } = {},
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(lms, ["get", target, "--yes"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let settled = false;
    let lastReport = 0;
    let recentLines: string[] = [];
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      rejectPromise(new Error("LM Studio download timed out."));
    }, 30 * 60_000);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      rejectPromise(new Error("Download canceled."));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    const handleChunk = (chunk: Buffer) => {
      const cleaned = stripAnsi(chunk.toString("utf8"));
      const pctMatch = cleaned.match(/(\d{1,3}(?:\.\d+)?)%/u);
      if (pctMatch && options.onPercent) {
        const now = Date.now();
        if (now - lastReport >= 150) {
          const pct = Math.min(99, Math.max(0, Math.round(Number(pctMatch[1]))));
          if (Number.isFinite(pct)) {
            lastReport = now;
            options.onPercent(pct);
          }
        }
      }
      for (const line of cleaned.split(/[\r\n]+/u)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.includes("█") || trimmed.includes("▏")) continue;
        recentLines.push(trimmed);
        if (recentLines.length > 8) recentLines = recentLines.slice(-8);
      }
    };
    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      rejectPromise(err);
    });
    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolvePromise();
        return;
      }
      const errLine =
        [...recentLines].reverse().find((l) => /error|failed|cannot|not found|denied/iu.test(l)) ??
        recentLines.at(-1);
      rejectPromise(
        new Error(
          errLine ||
            `LM Studio download failed (${sig ? `signal ${sig}` : `exit ${code ?? "unknown"}`}).`,
        ),
      );
    });
  });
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
    response = await fetch("http://127.0.0.1:1234/v1/chat/completions", {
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

/** Verifies an already-downloaded external engine model can actually load before selecting it. */
export async function verifyLocalModelLoadable(
  engine: LocalEngineId,
  modelId: string,
  options: { starter?: StarterLocalModel; signal?: AbortSignal } = {},
): Promise<void> {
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
    const before = await probeLmStudio(1_000);
    const beforeIds = new Set(before.models.map((m) => m.id));
    report({ stage: "downloading", percent: 0, detail: `Downloading ${model.displayName}…` });
    const target = lmStudioDownloadTarget(model);
    await runLmsGet(lms, target, {
      ...(options.signal ? { signal: options.signal } : {}),
      onPercent: (percent) =>
        report({ stage: "downloading", percent, detail: `Downloading ${model.displayName}…` }),
    });
    const after = await probeLmStudio(1_500);
    const added = after.models.find((m) => !beforeIds.has(m.id));
    const baseName = model.ggufFile.replace(/\.gguf$/iu, "").toLowerCase();
    const matched =
      added ??
      after.models.find(
        (m) =>
          m.id.toLowerCase().includes(model.id.toLowerCase()) ||
          m.id.toLowerCase().includes(baseName),
      );
    const modelId = matched?.id ?? model.id;
    report({ stage: "downloading", percent: 99, detail: `Checking LM Studio can run ${model.displayName}…` });
    await assertLmStudioCanLoad(modelId, options.signal ? { signal: options.signal } : {});
    report({ stage: "downloading", percent: 100, detail: `${model.displayName} ready` });
    return { engine: "lmstudio", modelId };
  }

  // Default zero-dependency path: llama.cpp binary + direct Hugging Face GGUF stream.
  if (!isValidStarterLocalModel(model)) {
    throw new Error("Invalid starter model metadata.");
  }
  await ensureManagedLlamaBinary(report, options.signal);
  const modelsDir = managedLlamaModelsDir();
  await mkdir(modelsDir, { recursive: true });
  const destGguf = join(modelsDir, model.ggufFile);
  if (!existsSync(destGguf)) {
    const existingLmStudioGguf = findExistingLmStudioGguf(model.ggufFile);
    let reused = false;
    if (existingLmStudioGguf) {
      try {
        symlinkSync(existingLmStudioGguf, destGguf, "file");
        reused = true;
      } catch {}
    }
    if (!reused) {
      await assertFreeDiskSpace(modelsDir, Math.round(model.sizeGb * 1.1 * 1e9) + 500_000_000);
      const url = `https://huggingface.co/${model.hfRepo}/resolve/main/${encodeURIComponent(model.ggufFile)}`;
      report({ stage: "downloading", percent: 0, detail: `Downloading ${model.displayName} (${model.sizeGb} GB)…` });
      await streamToFile(url, destGguf, {
        onPercent: (percent, done, total) =>
          report({
            stage: "downloading",
            percent,
            detail: `Downloading ${model.displayName} (${model.sizeGb} GB)…`,
            ...(total > 0 ? { bytes: { done, total } } : {}),
          }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
  }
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
): string {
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
    lines.push(`  ${engine}:`);
    lines.push(`    name: ${engine}`);
    lines.push(`    base_url: ${yamlScalar(first.baseUrl)}`);
    lines.push(`    api_key: ${yamlScalar(first.apiKey)}`);
    lines.push(`    discover_models: true`);
    lines.push(`    models:`);
    for (const m of models.slice(0, 50)) {
      lines.push(`      - ${yamlScalar(m.id)}`);
    }
  }
  if (lines.length === 0) return "";
  return [HERMES_LOCAL_START, ...lines, HERMES_LOCAL_END].join("\n");
}

function removeManagedBlock(yaml: string): string {
  const lines = yaml.split(/\r?\n/u);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (line.trim() === HERMES_LOCAL_START.trim()) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line.trim() === HERMES_LOCAL_END.trim()) skipping = false;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

function findExistingProviderKeys(yaml: string): Set<string> {
  const keys = new Set<string>();
  const lines = yaml.split(/\r?\n/u);
  let inProviders = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inProviders = /^providers\s*:/u.test(trimmed);
      continue;
    }
    if (inProviders && indent === 2) {
      const m = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*:/u);
      if (m?.[1]) keys.add(m[1].toLowerCase());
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
  detection: LocalInferenceState,
  configPath = join(hermesHome(), "config.yaml"),
): Promise<boolean> {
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
  const block = buildManagedHermesEntries(detection, userKeys);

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
      if (indent === 2 && !trimmed.startsWith("#") && trimmed.includes(":")) {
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
