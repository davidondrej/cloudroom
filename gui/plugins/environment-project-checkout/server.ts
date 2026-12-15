import { setTimeout as delay } from "node:timers/promises";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import type { PluginEnvironmentProviderProgress } from "@cloudroom/plugin-sdk/environment-provider";
import { reportHostProgress } from "room-environment-provider-host/progress";
import { z } from "zod";
import {
  checkoutBranchSelectionSchema,
  checkoutHostContract,
  checkoutHostSignals,
  type CheckoutBranchSelection,
  type CheckoutInspection,
} from "./contract.js";
import { PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID } from "./provider-id.js";
import {
  evaluateSwitchPolicy,
  type SwitchPolicyDecision,
} from "./switch-policy.js";

const CLAIM_POLL_MS = 50;
const ATTACH_TIMEOUT_MS = 15 * 60 * 1000;
// Initial folder reads on macOS can stall on TCC permissions or iCloud hydration (#1366).
// The first host progress signal ends this window so long switches can run uninterrupted.
const STALL_TIMEOUT_MS = 60 * 1000;

const STALLED_MESSAGE =
  "The project folder didn't respond for 60 seconds. If it's on a Mac, Cloudroom may lack access to it (System Settings → Privacy & Security → Files & Folders or Full Disk Access), or its iCloud files may not be downloaded.";
const LIVE_THREAD_MESSAGE =
  "Cannot checkout branch while another thread is using this workspace";
const PREPARING_MESSAGE = "Workspace is being prepared by another thread";
const LIVE_STATUSES = new Set(["starting", "active", "idle", "stopping"]);

export const checkoutInputsSchema = z.object({
  path: z.string().min(1).optional(),
  branch: checkoutBranchSelectionSchema.optional(),
});

function formatDecision(decision: SwitchPolicyDecision): string | null {
  switch (decision.kind) {
    case "conflicts":
      return "Checkout blocked by unresolved conflicts";
    case "in-progress-operation":
      return `Checkout blocked by an in-progress ${decision.operation}`;
    case "detached":
      return "Checkout blocked while HEAD is detached";
    case "unborn":
      return "Checkout blocked before the first commit";
    case "dirty":
      return "Checkout blocked by uncommitted changes";
    default:
      return null;
  }
}

function blockerFromInspection(
  inspection: CheckoutInspection,
  branch: CheckoutBranchSelection,
): string | null {
  const targetBranchName = branch.kind === "existing" ? branch.name : null;
  const decision = inspection.isGitRepo
    ? evaluateSwitchPolicy({
        repoState: "git",
        head: inspection.checkout,
        operation: inspection.operation,
        dirty: inspection.hasUncommittedChanges,
        targetBranchName,
      })
    : evaluateSwitchPolicy({
        repoState: "not-git",
        head: { kind: "unknown" },
        operation: { kind: "none" },
        dirty: null,
        targetBranchName,
      });
  return formatDecision(decision);
}

export default async function projectCheckoutPlugin(
  room: RoomPluginApi,
): Promise<void> {
  const hostClient = room.hosts.experimental_client({
    contract: checkoutHostContract,
    experimental_signals: checkoutHostSignals,
  });
  const activeOps = new Map<
    string,
    { report: PluginEnvironmentProviderProgress; clearStall: () => void }
  >();

  hostClient.experimental_onSignal("progress", (event) => {
    const entry = activeOps.get(event.payload.operationId);
    if (!entry) return;
    entry.clearStall();
    reportHostProgress(entry.report, event.payload);
  });

  async function hasOtherLiveThread(
    environments: ReadonlyArray<{ id: string }>,
    excludeThreadId: string | null,
  ): Promise<boolean> {
    for (const env of environments) {
      const threads = await room.sdk.threads.list({
        environmentId: env.id,
        archived: false,
      });
      if (
        threads.some(
          (t) => t.id !== excludeThreadId && LIVE_STATUSES.has(t.status),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  room.experimental_environments.register({
    id: PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
    displayName: "Project checkout",
    description: "Work in a project checkout on this machine.",
    icon: "Laptop",
    requires: { projectCheckout: true },
    inputs: checkoutInputsSchema,
    policy: { retireGraceMs: null },

    async validate(context) {
      const targetPath = context.inputs.path ?? context.projectCheckout.path;
      const environments = await room.sdk.environments.list({
        hostId: context.host.id,
        path: targetPath,
      });
      const foreign = environments.find(
        (env) =>
          env.status !== "destroyed" &&
          env.environmentProviderId !== null &&
          env.environmentProviderId !==
            PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
      );
      if (foreign) {
        return {
          action: "refuse",
          message: `This directory belongs to environment ${foreign.id}; reuse that environment instead.`,
        };
      }

      const branch = context.inputs.branch;
      if (!branch) return { action: "accept" };

      if (await hasOtherLiveThread(environments, null)) {
        return { action: "refuse", message: LIVE_THREAD_MESSAGE };
      }

      let inspection: CheckoutInspection;
      try {
        inspection = await hostClient.call(
          "inspectCheckout",
          { path: targetPath },
          { hostId: context.host.id },
        );
      } catch {
        return { action: "accept" };
      }

      const blocker = blockerFromInspection(inspection, branch);
      return blocker === null
        ? { action: "accept" }
        : { action: "refuse", message: blocker };
    },

    async create(context) {
      const hostId = context.host.id;
      const targetPath = context.inputs.path ?? context.projectCheckout.path;
      const branchInput = context.inputs.branch;

      const claimDeadline = Date.now() + ATTACH_TIMEOUT_MS;
      while (!(await context.experimental_claimPath(targetPath))) {
        context.signal.throwIfAborted();
        if (branchInput !== undefined || Date.now() >= claimDeadline) {
          return { status: "failed", message: PREPARING_MESSAGE };
        }
        await delay(CLAIM_POLL_MS, undefined, { signal: context.signal });
      }

      if (branchInput !== undefined) {
        const environments = await room.sdk.environments.list({
          hostId,
          path: targetPath,
        });
        if (await hasOtherLiveThread(environments, context.thread.id)) {
          return { status: "failed", message: LIVE_THREAD_MESSAGE };
        }
      }

      const branch =
        branchInput === undefined
          ? null
          : branchInput.kind === "existing"
            ? { kind: "existing" as const, name: branchInput.name }
            : {
                kind: "new" as const,
                name: context.suggestedBranchName,
                baseBranch: branchInput.baseBranch,
              };

      const operationId = `${context.pathKey}#${context.attempt}`;
      const stall = new AbortController();
      const stallTimer = setTimeout(() => stall.abort(), STALL_TIMEOUT_MS);
      activeOps.set(operationId, {
        report: context.report,
        clearStall: () => clearTimeout(stallTimer),
      });

      try {
        const response = await hostClient.call(
          "attach",
          { operationId, path: targetPath, branch },
          {
            hostId,
            signal: AbortSignal.any([context.signal, stall.signal]),
            timeoutMs: ATTACH_TIMEOUT_MS,
          },
        );
        if (response.status === "failed") {
          return { status: "failed", message: response.message };
        }
        return {
          status: "created",
          path: response.path,
          ownsPath:
            response.path === context.projectCheckout.path &&
            context.projectCheckout.experimental_ownsPath === true,
        };
      } catch (error) {
        // Only a host-confirmed AbortError from our stall timer proves the host stopped.
        // Any disconnect or caller abort rethrows so the folder stays claimed (#1366).
        if (
          context.signal.aborted ||
          !stall.signal.aborted ||
          !(error instanceof Error && error.name === "AbortError")
        ) {
          throw error;
        }
        return { status: "failed", message: STALLED_MESSAGE };
      } finally {
        clearTimeout(stallTimer);
        activeOps.delete(operationId);
      }
    },

    remove: async () => ({ status: "removed" }),
  });
}
