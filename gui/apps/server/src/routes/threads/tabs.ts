import { getStoredThreadTabs, replaceStoredThreadTabs } from "@cloudroom/db";
import {
  publicApiRoutes,
  threadTabsSchema,
  typedRoutes,
  type PublicApiSchema,
  type ThreadTab,
  type ThreadTabsWireResponse,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../../errors.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import type { AppDeps } from "../../types.js";

type WireTabEntry = ThreadTabsWireResponse["tabs"][number];

function stripNullHostProperty<T extends { hostId?: string | null }>(
  obj: T,
): Omit<T, "hostId"> | T {
  if (obj.hostId !== null) return obj;
  const copy = { ...obj };
  delete copy.hostId;
  return copy;
}

function projectTabToWire(tab: ThreadTab): WireTabEntry {
  if (tab.kind === "host-file-preview") {
    return stripNullHostProperty(tab) as WireTabEntry;
  }
  if (
    tab.kind === "plugin-panel" &&
    tab.fileOpenerOwner?.kind === "host-file-preview"
  ) {
    const normalizedOwner = stripNullHostProperty(tab.fileOpenerOwner);
    return normalizedOwner === tab.fileOpenerOwner
      ? tab
      : ({ ...tab, fileOpenerOwner: normalizedOwner } as WireTabEntry);
  }
  return tab;
}

class ThreadTabsRepository {
  constructor(private readonly deps: AppDeps) {}

  readWireState(threadId: string): ThreadTabsWireResponse {
    const record = getStoredThreadTabs(this.deps.db, threadId);
    if (!record) {
      return { revision: 0, tabs: [] };
    }
    const parsedTabs = threadTabsSchema.parse(
      JSON.parse(record.tabsJson) as unknown,
    );
    return {
      revision: record.revision,
      tabs: parsedTabs.map(projectTabToWire),
    };
  }

  saveTabs(args: {
    expectedRevision: number;
    tabs: ThreadTab[];
    threadId: string;
  }): ThreadTabsWireResponse {
    const outcome = replaceStoredThreadTabs(this.deps.db, {
      expectedRevision: args.expectedRevision,
      tabsJson: JSON.stringify(args.tabs),
      threadId: args.threadId,
    });
    if (outcome.outcome === "conflict") {
      throw new ApiError(
        409,
        "thread_tabs_conflict",
        "Thread tabs changed on another client",
        { details: { currentRevision: outcome.revision } },
      );
    }
    this.deps.hub.notifyThread(args.threadId, ["tabs-changed"]);
    return {
      revision: outcome.revision,
      tabs: args.tabs.map(projectTabToWire),
    };
  }
}

export function registerThreadTabRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const repository = new ThreadTabsRepository(deps);

  router.get(publicApiRoutes.threads.tabs, (context) => {
    const { id } = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(repository.readWireState(id));
  });

  router.put(publicApiRoutes.threads.updateTabs, (context, payload) => {
    const { id } = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(
      repository.saveTabs({
        expectedRevision: payload.expectedRevision,
        tabs: payload.tabs,
        threadId: id,
      }),
    );
  });
}
