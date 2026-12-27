import type { PluginPendingInteraction } from "@cloudroom/domain";
import { cloudApi, CloudError } from "./cloud-api";
import type { CloudRecord } from "./cloud-timeline";

const PINT_ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";
const ACCESS_UNLOCK_TTL_MS = 5 * 60_000;
const GPU_CARD_TTL_MS = 60 * 60_000;
const GPU_RECHECK_MS = 60_000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function newInteractionId(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let out = "pint_";
  for (const b of bytes) out += PINT_ALPHABET[b % PINT_ALPHABET.length];
  return out;
}

type TrackedEntry =
  | {
      kind: "secret";
      secretId: string;
      interaction: PluginPendingInteraction;
    }
  | {
      kind: "gpu";
      gpuId: string;
      maxCredits: number;
      interaction: PluginPendingInteraction;
    }
  | {
      kind: "sandbox_resize";
      resizeId: string;
      targetVcpus: number;
      targetMemoryMib: number;
      targetDiskGb: unknown;
      interaction: PluginPendingInteraction;
    }
  | {
      kind: "access_unlock";
      requestId: string;
      interaction: PluginPendingInteraction;
    };

/** Tracks active Cloud secret forms and GPU approval cards in Mac-off mode. */
export class CloudInteractions {
  private readonly byThread = new Map<string, Map<string, TrackedEntry>>();
  private readonly fetchedGpuIds = new Set<string>();
  private gpuTimer: ReturnType<typeof setInterval> | null = null;
  private rechecking = false;

  constructor(private readonly onChanged: (threadId: string) => void) {}

  private threadMap(threadId: string): Map<string, TrackedEntry> {
    let map = this.byThread.get(threadId);
    if (!map) {
      map = new Map();
      this.byThread.set(threadId, map);
    }
    return map;
  }

  list(threadId: string): PluginPendingInteraction[] {
    const map = this.byThread.get(threadId);
    if (!map || map.size === 0) return [];
    return [...map.values()].map((entry) => entry.interaction);
  }

  get(
    threadId: string,
    interactionId: string,
  ): PluginPendingInteraction | null {
    return this.byThread.get(threadId)?.get(interactionId)?.interaction ?? null;
  }

  hasPending(threadId: string): boolean {
    return (this.byThread.get(threadId)?.size ?? 0) > 0;
  }

  /** Drops open Core-held requests for a thread once its sandbox is asleep (Core discards waiters on stop). */
  clearSecrets(threadId: string): void {
    const map = this.byThread.get(threadId);
    if (!map) return;
    let changed = false;
    for (const [id, entry] of map) {
      if (entry.kind === "secret" || entry.kind === "access_unlock") {
        map.delete(id);
        changed = true;
      }
    }
    if (changed) this.onChanged(threadId);
  }

  follow(
    threadId: string,
    records: readonly CloudRecord[],
    live = true,
  ): void {
    let changed = false;
    for (const record of records) {
      if (record.kind === "secret_request") {
        if (this.applySecret(threadId, record, live)) changed = true;
      } else if (record.kind === "access_unlock_request") {
        if (this.applyAccessUnlock(threadId, record)) changed = true;
      } else if (record.kind === "gpu_request") {
        this.applyGpu(threadId, record);
      } else if (record.kind === "sandbox_resize_request") {
        this.applySandboxResize(threadId, record);
      }
    }
    if (changed) this.onChanged(threadId);
  }

  private applyAccessUnlock(threadId: string, record: CloudRecord): boolean {
    const data =
      record.data && typeof record.data === "object"
        ? (record.data as Record<string, unknown>)
        : null;
    if (!data || typeof data.id !== "string" || !data.id) return false;
    const map = this.threadMap(threadId);
    if (data.state === "closed") {
      let removed = false;
      for (const [interactionId, entry] of map) {
        if (entry.kind === "access_unlock" && entry.requestId === data.id) {
          map.delete(interactionId);
          removed = true;
        }
      }
      return removed;
    }
    if (data.state !== "open" || typeof data.action !== "string") return false;
    if (record.timestamp_ms && Date.now() - record.timestamp_ms > ACCESS_UNLOCK_TTL_MS) {
      return false;
    }
    for (const [interactionId, entry] of map) {
      if (entry.kind === "access_unlock") {
        if (entry.requestId === data.id) return false;
        map.delete(interactionId);
      }
    }
    const id = newInteractionId();
    const interaction: PluginPendingInteraction = {
      id,
      threadId,
      turnId: null,
      status: "pending",
      statusReason: null,
      createdAt: record.timestamp_ms ?? Date.now(),
      resolvedAt: null,
      origin: {
        kind: "plugin",
        pluginId: "connect",
        rendererId: "access-unlock",
      },
      payload: {
        kind: "plugin",
        title: "Unlock full access for this thread?",
        data: {
          agent: "The agent",
          action: data.action,
          detail: typeof data.detail === "string" ? data.detail : null,
          ...(typeof data.kind === "string" ? { kind: data.kind } : {}),
        },
      },
      resolution: null,
    };
    map.set(id, { kind: "access_unlock", requestId: data.id, interaction });
    return true;
  }

  private applySecret(
    threadId: string,
    record: CloudRecord,
    live: boolean,
  ): boolean {
    const data =
      record.data && typeof record.data === "object"
        ? (record.data as Record<string, unknown>)
        : null;
    if (!data || typeof data.id !== "string" || !data.id) return false;
    const map = this.threadMap(threadId);
    if (data.state === "closed") {
      let removed = false;
      for (const [interactionId, entry] of map) {
        if (entry.kind === "secret" && entry.secretId === data.id) {
          map.delete(interactionId);
          removed = true;
        }
      }
      return removed;
    }
    if (data.state !== "open" || typeof data.path !== "string") return false;
    const rawFields = Array.isArray(data.fields) ? data.fields : [];
    const fields = rawFields
      .filter(
        (f): f is { name: string; description?: string | null } =>
          f !== null &&
          typeof f === "object" &&
          typeof (f as { name?: unknown }).name === "string",
      )
      .map((f) => ({
        name: f.name,
        description: typeof f.description === "string" ? f.description : null,
      }));
    // Replace any older open secret request on this thread and cancel its waiter in Core, like desktop.
    for (const [interactionId, entry] of map) {
      if (entry.kind === "secret") {
        if (entry.secretId === data.id) return false;
        map.delete(interactionId);
        if (live) {
          void cloudApi
            .answerSecret(threadId, {
              id: entry.secretId,
              values: null,
              reason: "replaced by a newer request",
            })
            .catch(() => undefined);
        }
      }
    }
    const id = newInteractionId();
    const interaction: PluginPendingInteraction = {
      id,
      threadId,
      turnId: null,
      status: "pending",
      statusReason: null,
      createdAt: record.timestamp_ms ?? Date.now(),
      resolvedAt: null,
      origin: {
        kind: "plugin",
        pluginId: "secrets",
        rendererId: "secret-request",
      },
      payload: {
        kind: "plugin",
        title: "Add secrets",
        data: {
          purpose: typeof data.purpose === "string" ? data.purpose : null,
          destination: { kind: "dotenv", path: data.path },
          fields,
        },
      },
      resolution: null,
    };
    map.set(id, { kind: "secret", secretId: data.id, interaction });
    return true;
  }

  private applyGpu(threadId: string, record: CloudRecord): void {
    if (record.timestamp_ms && Date.now() - record.timestamp_ms > GPU_CARD_TTL_MS) {
      return;
    }
    const data =
      record.data && typeof record.data === "object"
        ? (record.data as Record<string, unknown>)
        : null;
    const gpuId = typeof data?.id === "string" ? data.id : "";
    if (!UUID_RE.test(gpuId) || this.fetchedGpuIds.has(gpuId)) return;
    this.fetchedGpuIds.add(gpuId);
    // Always fetch the authoritative GPU approval card from the website; never trust extra record fields.
    void cloudApi
      .gpu<{
        approval?: {
          id?: unknown;
          title?: unknown;
          payload?: Record<string, unknown>;
        };
      }>({ card: gpuId })
      .then((reply) => {
        const approval = reply.approval;
        if (
          !approval ||
          approval.id !== gpuId ||
          typeof approval.title !== "string" ||
          !approval.payload ||
          typeof approval.payload !== "object" ||
          typeof approval.payload.max_credits !== "number"
        ) {
          return;
        }
        const map = this.threadMap(threadId);
        for (const entry of map.values()) {
          if (entry.kind === "gpu" && entry.gpuId === gpuId) return;
        }
        const id = newInteractionId();
        const interaction: PluginPendingInteraction = {
          id,
          threadId,
          turnId: null,
          status: "pending",
          statusReason: null,
          createdAt: record.timestamp_ms ?? Date.now(),
          resolvedAt: null,
          origin: {
            kind: "plugin",
            pluginId: "gpu",
            rendererId: "gpu-approval",
          },
          payload: {
            kind: "plugin",
            title: approval.title.slice(0, 200),
            data: approval.payload as PluginPendingInteraction["payload"]["data"],
          },
          resolution: null,
        };
        map.set(id, {
          kind: "gpu",
          gpuId,
          maxCredits: approval.payload.max_credits,
          interaction,
        });
        this.ensureGpuWatch();
        this.onChanged(threadId);
      })
      .catch(() => {
        // Allow retry if the request failed transiently.
        this.fetchedGpuIds.delete(gpuId);
      });
  }

  private applySandboxResize(threadId: string, record: CloudRecord): void {
    if (record.timestamp_ms && Date.now() - record.timestamp_ms > GPU_CARD_TTL_MS) {
      return;
    }
    const data =
      record.data && typeof record.data === "object"
        ? (record.data as Record<string, unknown>)
        : null;
    const resizeId = typeof data?.id === "string" ? data.id : "";
    if (!UUID_RE.test(resizeId) || this.fetchedGpuIds.has(resizeId)) return;
    this.fetchedGpuIds.add(resizeId);
    // Fetch the authoritative resize card from the website; never trust extra record fields.
    void cloudApi
      .sandboxResize<{
        approval?: {
          id?: unknown;
          title?: unknown;
          payload?: Record<string, unknown>;
        };
      }>({ card: resizeId })
      .then((reply) => {
        const approval = reply.approval;
        if (
          !approval ||
          approval.id !== resizeId ||
          typeof approval.title !== "string" ||
          !approval.payload ||
          typeof approval.payload !== "object" ||
          typeof approval.payload.target_vcpus !== "number" ||
          typeof approval.payload.target_memory_mib !== "number"
        ) {
          return;
        }
        const map = this.threadMap(threadId);
        for (const entry of map.values()) {
          if (entry.kind === "sandbox_resize" && entry.resizeId === resizeId) return;
        }
        const id = newInteractionId();
        const interaction: PluginPendingInteraction = {
          id,
          threadId,
          turnId: null,
          status: "pending",
          statusReason: null,
          createdAt: record.timestamp_ms ?? Date.now(),
          resolvedAt: null,
          origin: {
            kind: "plugin",
            pluginId: "gpu",
            rendererId: "sandbox-resize-approval",
          },
          payload: {
            kind: "plugin",
            title: approval.title.slice(0, 200),
            data: approval.payload as PluginPendingInteraction["payload"]["data"],
          },
          resolution: null,
        };
        map.set(id, {
          kind: "sandbox_resize",
          resizeId,
          targetVcpus: approval.payload.target_vcpus,
          targetMemoryMib: approval.payload.target_memory_mib,
          targetDiskGb: approval.payload.target_disk_gb,
          interaction,
        });
        this.ensureGpuWatch();
        this.onChanged(threadId);
      })
      .catch(() => {
        this.fetchedGpuIds.delete(resizeId);
      });
  }

  private hasOpenGpu(): boolean {
    for (const map of this.byThread.values()) {
      for (const entry of map.values()) {
        if (entry.kind === "gpu" || entry.kind === "sandbox_resize") return true;
      }
    }
    return false;
  }

  private ensureGpuWatch(): void {
    if (!this.hasOpenGpu()) {
      if (this.gpuTimer) clearInterval(this.gpuTimer);
      this.gpuTimer = null;
      return;
    }
    this.gpuTimer ??= setInterval(() => void this.recheckGpus(), GPU_RECHECK_MS);
  }

  private async recheckGpus(): Promise<void> {
    if (this.rechecking || document.visibilityState !== "visible") return;
    this.rechecking = true;
    try {
      for (const [threadId, map] of this.byThread) {
        let changed = false;
        for (const [interactionId, entry] of map) {
          if (entry.kind !== "gpu" && entry.kind !== "sandbox_resize") continue;
          const req = entry.kind === "gpu"
            ? cloudApi.gpu<{ pending?: unknown; approval?: unknown }>({ card: entry.gpuId, check: true })
            : cloudApi.sandboxResize<{ pending?: unknown; approval?: unknown }>({ card: entry.resizeId, check: true });
          const stillPending = await req
            .then((reply) =>
              typeof reply.pending === "boolean"
                ? reply.pending
                : Boolean(reply.approval),
            )
            .catch((err: unknown) => !(err instanceof CloudError && err.status === 404));
          if (!stillPending) {
            map.delete(interactionId);
            changed = true;
          }
        }
        if (changed) this.onChanged(threadId);
      }
    } finally {
      this.rechecking = false;
      this.ensureGpuWatch();
    }
  }

  async respond(
    threadId: string,
    interactionId: string,
    value: unknown,
  ): Promise<PluginPendingInteraction | null> {
    const map = this.byThread.get(threadId);
    const entry = map?.get(interactionId);
    if (!entry) return null;
    if (entry.kind === "secret") {
      const obj =
        value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : null;
      const rawValues =
        obj?.values && typeof obj.values === "object" && !Array.isArray(obj.values)
          ? (obj.values as Record<string, unknown>)
          : null;
      if (!rawValues) throw new Error("Secret values are required.");
      const values: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawValues)) {
        if (typeof v !== "string") throw new Error("Invalid secret value.");
        values[k] = v;
      }
      await cloudApi.answerSecret(threadId, { id: entry.secretId, values });
    } else if (entry.kind === "access_unlock") {
      const obj =
        value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : null;
      if (typeof obj?.allowed !== "boolean") {
        throw new Error("Unlock decision is required.");
      }
      await cloudApi.answerAccessUnlock(threadId, {
        request_id: entry.requestId,
        allowed: obj.allowed,
      });
    } else {
      const obj =
        value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : null;
      if (typeof obj?.approve !== "boolean") {
        throw new Error("Approval decision is required.");
      }
      if (entry.kind === "gpu") {
        await cloudApi.gpu({
          decide: {
            id: entry.gpuId,
            approve: obj.approve,
            max_credits: entry.maxCredits,
            ...(obj.approve && obj.volume ? { volume: obj.volume } : {}),
          },
        });
      } else {
        await cloudApi.sandboxResize({
          decide: {
            id: entry.resizeId,
            approve: obj.approve,
            target_vcpus: entry.targetVcpus,
            target_memory_mib: entry.targetMemoryMib,
            target_disk_gb: entry.targetDiskGb,
          },
        });
      }
    }
    map!.delete(interactionId);
    this.ensureGpuWatch();
    this.onChanged(threadId);
    return {
      ...entry.interaction,
      status: "resolved",
      resolvedAt: Date.now(),
      resolution: { kind: "plugin_submitted" },
    };
  }

  async cancel(
    threadId: string,
    interactionId: string,
  ): Promise<PluginPendingInteraction | null> {
    const map = this.byThread.get(threadId);
    const entry = map?.get(interactionId);
    if (!entry) return null;
    if (entry.kind === "secret") {
      await cloudApi.answerSecret(threadId, {
        id: entry.secretId,
        values: null,
        reason: "user",
      });
    } else if (entry.kind === "access_unlock") {
      await cloudApi.answerAccessUnlock(threadId, {
        request_id: entry.requestId,
        allowed: false,
      });
    } else if (entry.kind === "gpu") {
      await cloudApi.gpu({
        decide: {
          id: entry.gpuId,
          approve: false,
          max_credits: entry.maxCredits,
        },
      });
    } else {
      await cloudApi.sandboxResize({
        decide: {
          id: entry.resizeId,
          approve: false,
          target_vcpus: entry.targetVcpus,
          target_memory_mib: entry.targetMemoryMib,
          target_disk_gb: entry.targetDiskGb,
        },
      });
    }
    map!.delete(interactionId);
    this.ensureGpuWatch();
    this.onChanged(threadId);
    return {
      ...entry.interaction,
      status: "interrupted",
      statusReason: "user",
      resolvedAt: Date.now(),
    };
  }
}
