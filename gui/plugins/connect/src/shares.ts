import { z } from "zod";
import type {
  PluginHosts,
  PluginKvStorage,
  PluginLogger,
  RoomPluginApi,
} from "@cloudroom/plugin-sdk";
import {
  ShareHostNotFoundError,
  type ShareHost,
  type ShareHostResolver,
} from "./hosts.js";
import {
  connectPublicProtocol,
  deriveConnectBaseUrl,
  type ConnectCredential,
} from "@cloudroom/connect-client";
import { MAX_SHARE_NAMES, isShareName } from "@cloudroom/domain/share-name";
import type { ShareListing } from "./types.js";

export const SHARES_KV_KEY = "shares";
// Apart from the shares, so an older app that reads those still can.
const SHARE_NAMES_KV_KEY = "share-names";

const persistedShareSchema = z
  .object({
    hostId: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535),
    createdAt: z.number(),
  })
  .strict();
const sharesContainerSchema = z.record(z.string(), z.unknown());

interface RestoredShare {
  hostId: string | null;
  port: number;
  createdAt: number;
}

/** An app's readable name, like `vertical-ai-canvas`. It outlives the share, so the app gets the same link next time. */
const appNameSchema = z.object({
  /** The relay address it belongs to: this computer's or its remote host's. Another account's can't use it. */
  label: z.string().min(1),
  name: z.string().refine(isShareName),
  /** The port it opens. Null once another app has that port. */
  port: z.number().int().min(1).max(65535).nullable(),
  app: z.object({ folder: z.string().nullable(), title: z.string() }),
});
type AppName = z.infer<typeof appNameSchema>;
/** As many as the relay keeps per host. */
const MAX_APP_NAMES = 200;

export interface ShareRemoval {
  removed: boolean;
  hostId: string;
  hostName: string;
}

export class SharePortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SharePortError";
  }
}

export function parseSharePort(raw: unknown): number {
  const asNumber =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  if (!Number.isInteger(asNumber) || asNumber < 1 || asNumber > 65535) {
    throw new SharePortError(
      `Invalid port "${String(raw)}": must be an integer between 1 and 65535`,
    );
  }
  return asNumber;
}

export function sharePublicUrl(
  credential: Pick<ConnectCredential, "serverUrl" | "handle">,
  port: number,
): string {
  const base = deriveConnectBaseUrl(credential.serverUrl);
  const url = new URL(base);
  return `${url.protocol}//${credential.handle}--${port}.${url.host}`;
}

export function machineSharePublicUrl(
  identity: { label: string; baseDomain: string },
  port: number,
): string {
  return `${connectPublicProtocol(identity.baseDomain)}//${identity.label}--${port}.${identity.baseDomain}`;
}

/** `names` best first, then the best one with a number, for when others have them all. Never one of our own apps'. */
function nameOffers(names: string[], ours: Set<string>): string[] {
  const [best] = names;
  const numbers = [2, 3, 4, 5, 6, 7, 8, 9, ...[0, 0, 0].map(() => 10 + Math.floor(Math.random() * 990))];
  return [...names, ...(best ? numbers.map((number) => `${best}-${number}`) : [])]
    .filter((name) => !ours.has(name))
    .slice(0, MAX_SHARE_NAMES);
}

/** `localhost`, not 127.0.0.1: Next.js's dev server takes its live connection only from that name, and its page is dead
 *  without it. */
export function shareLoopbackOrigin(port: number): string {
  return `http://localhost:${port}`;
}

export function shareLoopbackHost(port: number): string {
  return `localhost:${port}`;
}

export function serverOwnPort(loopbackBaseUrl: string): number {
  const url = new URL(loopbackBaseUrl);
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

interface ShareRegistryOptions {
  kv: Pick<PluginKvStorage, "get" | "set" | "delete">;
  hosts: Pick<PluginHosts, "declareSharedPorts" | "ensureSharedPortTunnel">;
  hostResolver: ShareHostResolver;
  getLoopbackBaseUrl: () => string;
  getCredential: () => ConnectCredential | null;
  /** Readable links. Without it, every port keeps its own address, `<id>--<port>`. */
  naming?: {
    /** What the app behind a port may be called. */
    suggest: RoomPluginApi["sdk"]["cloudroom"]["linkName"];
    /** Takes the first free name for a port on the relay. Null when others have them all. */
    claim: (input: { port: number; machine?: string; names: string[] }) => Promise<string | null>;
  };
  log: Pick<PluginLogger, "warn">;
  onChange?: () => void;
}

function shareKey(hostId: string, port: number): string {
  return `${hostId}:${port}`;
}

function restoredShareKey(hostId: string | null, port: number): string {
  return hostId === null ? `legacy-server:${port}` : shareKey(hostId, port);
}

const UNRESOLVED_SERVER_HOST_ID = "server";

function compareListings(a: ShareListing, b: ShareListing): number {
  return (
    a.hostName.localeCompare(b.hostName) ||
    a.hostId.localeCompare(b.hostId) ||
    a.port - b.port
  );
}

function sharedPortErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  if (
    "body" in error &&
    typeof error.body === "object" &&
    error.body !== null &&
    "code" in error.body &&
    typeof error.body.code === "string"
  ) {
    return error.body.code;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ShareRegistry {
  private shares = new Map<string, RestoredShare>();
  /** The last one named is the last one here. */
  private names: AppName[] = [];
  /** Names are given one at a time, so two apps never get the same one. */
  private naming: Promise<unknown> = Promise.resolve();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private serverHostId: string | null = null;
  private lastListings: ShareListing[] = [];
  private readonly declaredMachineHostIds = new Set<string>();

  constructor(private readonly options: ShareRegistryOptions) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = this.loadOnce();
    try {
      await this.loading;
      this.loaded = true;
    } finally {
      this.loading = null;
    }
  }

  private async loadOnce(): Promise<void> {
    const names = z.array(z.unknown()).catch([]).parse(await this.options.kv.get<unknown>(SHARE_NAMES_KV_KEY));
    this.names = names.flatMap((entry) => appNameSchema.safeParse(entry).data ?? []);
    const raw = await this.options.kv.get<unknown>(SHARES_KV_KEY);
    const next = new Map<string, RestoredShare>();
    if (raw === undefined) {
      this.shares = next;
      return;
    }
    const record = sharesContainerSchema.safeParse(raw);
    if (!record.success) {
      this.options.log.warn("ignoring malformed shared-port registry");
      this.shares = next;
      return;
    }
    for (const [storageKey, rawEntry] of Object.entries(record.data)) {
      try {
        const parsed = persistedShareSchema.safeParse(rawEntry);
        if (!parsed.success) {
          this.options.log.warn(
            `skipping malformed shared-port entry "${storageKey}": ${z.prettifyError(parsed.error)}`,
          );
          continue;
        }
        const hostId = parsed.data.hostId ?? null;
        const share: RestoredShare = {
          hostId,
          port: parsed.data.port,
          createdAt: parsed.data.createdAt,
        };
        next.set(restoredShareKey(hostId, share.port), share);
      } catch (error) {
        this.options.log.warn(
          `skipping shared-port entry "${storageKey}" after an unexpected hydration error: ${errorMessage(error)}`,
        );
      }
    }
    this.shares = next;
    this.lastListings = [...next.values()]
      .map((share) => this.seededListing(share))
      .sort(compareListings);
  }

  private seededListing(share: RestoredShare): ShareListing {
    return {
      hostId: share.hostId ?? this.serverHostId ?? UNRESOLVED_SERVER_HOST_ID,
      hostName: share.hostId ?? "server host",
      port: share.port,
      createdAt: share.createdAt,
      url: "",
      unavailableReason: "Share URL has not been resolved yet.",
    };
  }

  hasServerPort(port: number): boolean {
    for (const share of this.shares.values()) {
      if (share.port !== port) continue;
      if (share.hostId === null || share.hostId === this.serverHostId) {
        return true;
      }
    }
    return false;
  }

  async list(hostId?: string): Promise<ShareListing[]> {
    await this.load();
    const listings = await Promise.all(
      [...this.shares.values()].map((share) => this.resolveListing(share)),
    );
    listings.sort(compareListings);
    this.lastListings = listings;
    return hostId === undefined
      ? listings
      : listings.filter((share) => share.hostId === hostId);
  }

  snapshot(): ShareListing[] {
    return this.lastListings;
  }

  async add(port: number, host: ShareHost): Promise<ShareListing> {
    await this.load();
    const validated = parseSharePort(port);
    if (
      host.isServer &&
      validated === serverOwnPort(this.options.getLoopbackBaseUrl())
    ) {
      throw new SharePortError(
        `Cannot share port ${validated}: that is the Cloudroom server's own port — the bare handle URL already serves Cloudroom`,
      );
    }
    const credential = this.options.getCredential();
    if (credential === null) {
      throw new SharePortError(
        "Cloudroom Connect is not set up yet — sign in to Cloudroom, then try again",
      );
    }
    if (host.isServer) this.serverHostId = host.id;
    const existing = [...this.shares.values()].find(
      (share) =>
        share.port === validated &&
        (share.hostId === host.id || (share.hostId === null && host.isServer)),
    );
    if (existing) {
      const listing = await this.resolveListing(existing, host);
      this.updateSnapshot(listing, existing.hostId === null);
      return listing;
    }

    const url = await this.urlFor(host, validated);
    const key = shareKey(host.id, validated);
    const share: RestoredShare = {
      hostId: host.id,
      port: validated,
      createdAt: Date.now(),
    };
    this.shares.set(key, share);
    try {
      if (!host.isServer) this.declare(host.id);
      await this.persist();
    } catch (error) {
      this.shares.delete(key);
      if (!host.isServer) this.restoreDeclaration(host.id);
      throw error;
    }
    const listing: ShareListing = {
      hostId: host.id,
      hostName: host.name,
      port: validated,
      createdAt: share.createdAt,
      url,
    };
    this.updateSnapshot(listing, false);
    this.options.onChange?.();
    return listing;
  }

  /** Gives a shared port its readable link, or `wanted`. Without one it keeps the link it has, unless `wanted` was asked for. */
  async name(port: number, host: ShareHost, wanted?: string): Promise<ShareListing> {
    if (wanted !== undefined && !isShareName(wanted)) {
      throw new SharePortError(`"${wanted}" can't be a link's name. Use 2 or more words with dashes, like todo-list-app.`);
    }
    const run = this.naming.then(() => this.nameNow(port, host, wanted));
    this.naming = run.catch(() => {});
    const failure = await run.then(() => null, (error: unknown) => errorMessage(error));
    const share = this.shares.get(shareKey(host.id, port));
    if (!share) throw new SharePortError(`Port ${port} is no longer shared.`);
    const listing = await this.resolveListing(share, host);
    this.updateSnapshot(listing, false);
    this.options.onChange?.();
    if (failure === null) return listing;
    if (wanted !== undefined) throw new SharePortError(`${failure} The link is still ${listing.url}`);
    this.options.log.warn(`port ${port} keeps the link it has: ${failure}`);
    return listing;
  }

  private async nameNow(port: number, host: ShareHost, wanted: string | undefined): Promise<void> {
    const { naming } = this.options;
    const key = shareKey(host.id, port);
    const share = this.shares.get(key);
    const label = (await this.address(host, port))?.label;
    if (!naming || share === undefined || label === undefined) return;
    const ours = this.names.filter((entry) => entry.label === label);
    const { app, keep, names } = await naming.suggest({
      hostId: host.id,
      port,
      named: ours.map(({ name, port, app }) => ({ name, port, app })),
      pick: wanted === undefined,
    });
    const taken = new Set(ours.map((entry) => entry.name));
    const offers = wanted !== undefined ? [wanted] : keep !== null ? [keep] : nameOffers(names, taken);
    if (offers.length === 0) return;
    const name = await naming.claim({ port, ...(host.isServer ? {} : { machine: label }), names: offers });
    // Meanwhile the share may have ended, or this computer moved to another account.
    if (this.shares.get(key) !== share || (await this.address(host, port))?.label !== label) return;
    const last = ours.find((entry) => entry.name === (name ?? keep));
    // The port shows one app, so the name it had waits for its own app. A name that others took meanwhile is gone.
    const rest = this.names.filter((entry) => entry !== last).map((entry) => (name !== null && entry.label === label && entry.port === port ? { ...entry, port: null } : entry));
    this.names = name === null ? rest : [...rest, { label, name, port, app: app ?? last?.app ?? { folder: null, title: "" } }].slice(-MAX_APP_NAMES);
    await this.options.kv.set(SHARE_NAMES_KV_KEY, this.names);
    if (name === null && wanted !== undefined) throw new SharePortError(`The name ${wanted} is taken.`);
  }

  async remove(port: number, hostSelector: string): Promise<ShareRemoval> {
    await this.load();
    const validated = parseSharePort(port);
    const selector = hostSelector.trim();
    if (selector.length === 0) {
      throw new SharePortError("--host requires a name or id");
    }
    const resolved = await this.findForRemoval(validated, selector);
    if (!resolved) {
      return { removed: false, hostId: selector, hostName: selector };
    }
    const { key, share } = resolved;
    let host: ShareHost | undefined;
    try {
      host = await this.resolveHost(share);
    } catch {}
    const publicHostId = host?.id ?? share.hostId ?? selector;
    const hostName = host?.name ?? "removed host";
    this.shares.delete(key);
    try {
      await this.persist();
    } catch (error) {
      this.shares.set(key, share);
      throw error;
    }
    const declarationHostId =
      host?.isServer === false
        ? host.id
        : host === undefined && share.hostId !== null
          ? share.hostId
          : undefined;
    if (declarationHostId !== undefined) {
      try {
        this.declare(declarationHostId);
      } catch (error) {
        this.options.log.warn(
          `failed to update shared ports after removing port ${validated} from host ${declarationHostId}: ${errorMessage(error)}`,
        );
      }
    }
    const removedListingIds = this.snapshotAliases(
      publicHostId,
      share.hostId === null,
    );
    this.lastListings = this.lastListings.filter(
      (entry) =>
        !(entry.port === validated && removedListingIds.has(entry.hostId)),
    );
    this.options.onChange?.();
    return { removed: true, hostId: publicHostId, hostName };
  }

  clearMachineDeclarations(): void {
    for (const hostId of this.declaredMachineHostIds) {
      try {
        this.options.hosts.declareSharedPorts(hostId, []);
      } catch (error) {
        this.options.log.warn(
          `failed to clear shared ports for host ${hostId}: ${errorMessage(error)}`,
        );
      }
    }
    this.declaredMachineHostIds.clear();
  }

  async declareMachineShares(
    isActivationCurrent: () => boolean,
  ): Promise<void> {
    if (!isActivationCurrent() || this.options.getCredential() === null) return;
    const serverHostId = await this.options.hostResolver.serverHostId();
    if (!isActivationCurrent()) return;
    this.serverHostId = serverHostId;
    await this.normalizeLegacyShares(serverHostId);
    let firstError: unknown;
    for (const hostId of this.machineHostIds()) {
      if (!isActivationCurrent()) return;
      try {
        this.declare(hostId);
      } catch (error) {
        firstError ??= error;
        this.options.log.warn(
          `failed to declare shared ports for host ${hostId}: ${errorMessage(error)}`,
        );
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async normalizeLegacyShares(serverHostId: string): Promise<void> {
    let changed = false;
    for (const [key, share] of [...this.shares]) {
      if (share.hostId !== null) continue;
      this.shares.delete(key);
      const canonicalKey = shareKey(serverHostId, share.port);
      if (!this.shares.has(canonicalKey)) {
        this.shares.set(canonicalKey, { ...share, hostId: serverHostId });
      }
      changed = true;
    }
    if (!changed) return;
    try {
      await this.persist();
    } catch (error) {
      this.options.log.warn(
        `failed to persist normalized legacy shares: ${errorMessage(error)}`,
      );
    }
  }

  private snapshotAliases(hostId: string, wasLegacy: boolean): Set<string> {
    const aliases = new Set([hostId]);
    if (wasLegacy || hostId === this.serverHostId) {
      aliases.add(UNRESOLVED_SERVER_HOST_ID);
      if (this.serverHostId !== null) aliases.add(this.serverHostId);
    }
    return aliases;
  }

  private updateSnapshot(listing: ShareListing, wasLegacy: boolean): void {
    const aliases = this.snapshotAliases(listing.hostId, wasLegacy);
    const next = this.lastListings.filter(
      (entry) => !(entry.port === listing.port && aliases.has(entry.hostId)),
    );
    next.push(listing);
    next.sort(compareListings);
    this.lastListings = next;
  }

  private async resolveListing(
    share: RestoredShare,
    knownHost?: ShareHost,
  ): Promise<ShareListing> {
    let host = knownHost;
    try {
      host ??= await this.resolveHost(share);
      if (host.isServer) this.serverHostId = host.id;
      return {
        hostId: host.id,
        hostName: host.name,
        port: share.port,
        createdAt: share.createdAt,
        url: await this.urlFor(host, share.port),
      };
    } catch (error) {
      return this.unavailableListing(share, error, host);
    }
  }

  private async resolveHost(share: RestoredShare): Promise<ShareHost> {
    return share.hostId === null
      ? this.options.hostResolver.serverHost()
      : this.options.hostResolver.byId(share.hostId);
  }

  private unavailableListing(
    share: RestoredShare,
    error: unknown,
    host?: ShareHost,
  ): ShareListing {
    return {
      hostId:
        host?.id ??
        share.hostId ??
        this.serverHostId ??
        UNRESOLVED_SERVER_HOST_ID,
      hostName:
        host?.name ??
        (error instanceof ShareHostNotFoundError
          ? "removed host"
          : (share.hostId ?? "server host")),
      port: share.port,
      createdAt: share.createdAt,
      url: "",
      unavailableReason: this.unavailableReason(share, error),
    };
  }

  private unavailableReason(share: RestoredShare, error: unknown): string {
    if (error instanceof ShareHostNotFoundError) {
      return `Host ${error.hostId} was removed. Run \`room-cli connect unexpose ${share.port} --host ${error.hostId}\` to prune this share.`;
    }
    return error instanceof SharePortError
      ? error.message
      : `Share URL unavailable: ${errorMessage(error)}`;
  }

  private async urlFor(host: ShareHost, port: number): Promise<string> {
    const address = await this.address(host, port);
    if (address === null) return `http://127.0.0.1:${port}`;
    const named = this.names.find((entry) => entry.label === address.label && entry.port === port);
    if (!named) return address.url;
    const url = new URL(address.url);
    return `${url.protocol}//${named.name}.${url.host.slice(url.host.indexOf(".") + 1)}`;
  }

  /** A host's address on the relay, and a port's own link there, `<id>--<port>`. Null before this computer has one. */
  private async address(host: ShareHost, port: number): Promise<{ label: string; url: string } | null> {
    if (host.isServer) {
      const credential = this.options.getCredential();
      return credential && { label: credential.handle, url: sharePublicUrl(credential, port) };
    }
    try {
      const identity = await this.options.hosts.ensureSharedPortTunnel(host.id);
      return { label: identity.label, url: machineSharePublicUrl(identity, port) };
    } catch (error) {
      const prefix = `Cannot share port ${port} from host "${host.name}" (${host.id})`;
      const code = sharedPortErrorCode(error);
      if (code === "connect_host_unenrolled") {
        throw new SharePortError(
          `${prefix}: this host has no Cloudroom Connect machine credential. Enroll it via Connect in Settings > Machines.`,
        );
      }
      if (code === "connect_host_offline" || code === "host_unavailable") {
        throw new SharePortError(
          `${prefix}: this host is not connected right now. Bring the host online and try again.`,
        );
      }
      throw new SharePortError(`${prefix}: ${errorMessage(error)}`);
    }
  }

  private machineHostIds(): string[] {
    return [
      ...new Set(
        [...this.shares.values()]
          .map((share) => share.hostId)
          .filter(
            (hostId): hostId is string =>
              hostId !== null && hostId !== this.serverHostId,
          ),
      ),
    ];
  }

  private async findForRemoval(
    port: number,
    selector: string,
  ): Promise<{ key: string; share: RestoredShare } | undefined> {
    for (const [key, share] of this.shares) {
      if (share.port !== port) continue;
      if (share.hostId === selector) return { key, share };
      if (
        share.hostId === null &&
        (selector === this.serverHostId ||
          selector === UNRESOLVED_SERVER_HOST_ID)
      ) {
        return { key, share };
      }
    }
    const matches: Array<{ key: string; share: RestoredShare }> = [];
    for (const [key, share] of this.shares) {
      if (share.port !== port) continue;
      try {
        const host = await this.resolveHost(share);
        if (
          host.id === selector ||
          host.name.toLocaleLowerCase() === selector.toLocaleLowerCase()
        ) {
          matches.push({ key, share });
        }
      } catch {}
    }
    if (matches.length > 1) {
      throw new SharePortError(
        `host name "${selector}" is ambiguous; pass a host id`,
      );
    }
    return matches[0];
  }

  private declare(hostId: string): void {
    const ports = [...this.shares.values()]
      .filter((share) => share.hostId === hostId)
      .map((share) => share.port)
      .sort((a, b) => a - b);
    this.options.hosts.declareSharedPorts(hostId, ports);
    if (ports.length === 0) {
      this.declaredMachineHostIds.delete(hostId);
    } else {
      this.declaredMachineHostIds.add(hostId);
    }
  }

  private restoreDeclaration(hostId: string): void {
    try {
      this.declare(hostId);
    } catch (error) {
      this.options.log.warn(
        `failed to restore shared ports for host ${hostId}: ${errorMessage(error)}`,
      );
    }
  }

  private async persist(): Promise<void> {
    if (this.shares.size === 0) {
      await this.options.kv.delete(SHARES_KV_KEY);
      return;
    }
    const map: Record<string, unknown> = {};
    for (const share of this.shares.values()) {
      const storageKey =
        share.hostId === null
          ? String(share.port)
          : shareKey(share.hostId, share.port);
      map[storageKey] = {
        ...(share.hostId === null ? {} : { hostId: share.hostId }),
        port: share.port,
        createdAt: share.createdAt,
      };
    }
    await this.options.kv.set(SHARES_KV_KEY, map);
  }
}
