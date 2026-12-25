// An agent or room-cli asked to install or update a plugin, or to install a
// skill from skills.sh. Only a click here runs it (ADR 0260): the server holds
// the request until a person answers, and it says what the request would do.
// This only prints that.
import { useEffect, useState, type ComponentProps } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DescribedPlugin, DetailRow } from "@cloudroom/server-contract";
import { appToast } from "@/components/ui/app-toast.js";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import { humanClickRequestsQueryKey } from "@/hooks/queries/query-keys";
import { pluginPrint, Print, PrintDialog, PrintRows } from "./PluginPrint";

interface ClickRequest {
  id: string;
  action: string;
  title: string;
  verb:
    | "Install"
    | "Update"
    | "Teleport"
    | "Apply"
    | "Allow"
    | "Save"
    | "Disconnect";
  rows: DetailRow[];
  /** Plugin installs and updates only. */
  plugin?: DescribedPlugin;
  askedBy: string | null;
  response: { status: number; body: unknown } | null;
}

const PENDING_VERB: Record<ClickRequest["verb"], string> = {
  Install: "Installing",
  Update: "Updating",
  Teleport: "Moving",
  Apply: "Applying",
  Allow: "Allowing",
  Save: "Saving",
  Disconnect: "Disconnecting",
};

// A dialog that appears under the pointer mid-click must not take that click as a yes.
const ARM_DELAY_MS = 500;

const isSkill = (request: ClickRequest): boolean =>
  request.action === "skill-registry-install";

const isTeleport = (request: ClickRequest): boolean =>
  request.action === "teleport-local";

const isSetupApply = (request: ClickRequest): boolean =>
  request.action === "setup-apply";

const isVps = (request: ClickRequest): boolean =>
  request.action === "cloud-vps";

const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};

async function call(path: string, method: "GET" | "POST"): Promise<unknown> {
  const response = await fetch(`/api/v1/human-clicks${path}`, {
    method,
    ...(method === "POST"
      ? { headers: { "content-type": "application/json" }, body: "{}" }
      : {}),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(text(record(body).message) ?? `HTTP ${response.status}`);
  }
  return body;
}

export function HumanClickRequests() {
  const queryClient = useQueryClient();
  const requests = useQuery({
    queryKey: humanClickRequestsQueryKey(),
    queryFn: async () =>
      (record(await call("", "GET")).requests ?? []) as ClickRequest[],
    refetchOnWindowFocus: true,
    retry: false,
  });
  let request = requests.data?.[0];
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: humanClickRequestsQueryKey() });

  const answer = useMutation({
    meta: { showErrorToast: false },
    mutationFn: async (args: { request: ClickRequest; approve: boolean }) =>
      (await call(
        `/${args.request.id}/${args.approve ? "approve" : "decline"}`,
        "POST",
      )) as ClickRequest,
    onSuccess: (answered, args) => {
      if (!args.approve) return;
      const result = answered.response;
      if (isVps(answered)) {
        if (result !== null && result.status < 400) {
          void queryClient.invalidateQueries({ queryKey: ["cloudroom-vps"] });
          appToast.success(
            answered.verb === "Disconnect"
              ? "VPS disconnected"
              : answered.verb === "Save"
                ? "VPS settings updated"
                : "VPS pairing code created",
          );
          return;
        }
        const failure = record(result?.body);
        appToast.error("VPS action failed", {
          description:
            text(failure.error) ?? text(failure.message) ?? "Unknown error",
        });
        return;
      }
      if (isTeleport(answered)) {
        if (result !== null && result.status < 400) {
          const deferred = record(result.body).deferred === true;
          appToast.success(
            deferred
              ? "Teleport to Local queued for when the turn ends"
              : "Moving thread to Local",
          );
          return;
        }
        const failure = record(result?.body);
        appToast.error("Could not move thread to Local", {
          description:
            text(failure.error) ?? text(failure.message) ?? "Unknown error",
        });
        return;
      }
      if (isSetupApply(answered)) {
        if (result !== null && result.status < 400) {
          appToast.success("Cloudroom setup applied");
          void invalidatePluginList({ queryClient });
          return;
        }
        const failure = record(result?.body);
        appToast.error("Could not apply setup", {
          description:
            text(failure.error) ?? text(failure.message) ?? "Unknown error",
        });
        return;
      }
      const done = answered.verb === "Update" ? "updated" : "installed";
      const noun = isSkill(answered) ? "Skill" : "Plugin";
      if (result !== null && result.status < 400) {
        appToast.success(`${noun} ${done}`);
        if (!isSkill(answered)) void invalidatePluginList({ queryClient });
        return;
      }
      const failure = record(result?.body);
      appToast.error(`${noun} was not ${done}`, {
        description:
          text(failure.error) ?? text(failure.message) ?? "Unknown error",
      });
    },
    onError: (error) =>
      appToast.error("Could not answer the request", {
        description: error instanceof Error ? error.message : String(error),
      }),
    onSettled: refresh,
  });

  // Stays on screen while its install runs, though it has left the waiting list.
  if (answer.isPending && answer.variables) request = answer.variables.request;
  const shownId = request?.id;
  const [armedId, setArmedId] = useState<string | undefined>();
  useEffect(() => {
    if (shownId === undefined) return;
    const timer = setTimeout(() => setArmedId(shownId), ARM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [shownId]);

  if (request === undefined) return null;
  const shown = request;
  const running = answer.isPending && answer.variables.approve;
  const decline = () => answer.mutate({ request: shown, approve: false });
  return (
    <PrintDialog
      open
      onOpenChange={(open) => {
        if (!open && !answer.isPending) decline();
      }}
      testId="human-click-request"
    >
      <Print
        key={shown.id}
        {...requestPrint(shown, running)}
        pending={running ? `${PENDING_VERB[shown.verb]}…` : null}
        approve={{
          label: shown.verb,
          disabled: answer.isPending || armedId !== shown.id,
          onClick: () => answer.mutate({ request: shown, approve: true }),
        }}
        decline={{
          label: "Decline",
          disabled: answer.isPending,
          onClick: decline,
        }}
      />
    </PrintDialog>
  );
}

/** What the popup prints for each kind of request. The values are the server's own account of it. */
function requestPrint(
  request: ClickRequest,
  running: boolean,
): Omit<ComponentProps<typeof Print>, "decline"> {
  const row = (label: string) =>
    request.rows.find((candidate) => candidate.label === label)?.value;
  const verb = running ? PENDING_VERB[request.verb] : request.verb;
  const askedBy = request.askedBy ?? "an agent or room-cli";
  const asked = {
    source: `asked by ${askedBy}`,
    details: [{ label: "asked by", value: askedBy }, ...request.rows],
  };
  if (request.plugin !== undefined) {
    return {
      ...asked,
      ...pluginPrint(request.plugin),
      action: `${verb} plugin`,
      update: request.verb === "Update",
    };
  }
  if (isSkill(request)) {
    return {
      ...asked,
      source: row("source") ?? asked.source,
      action: `${verb} skill`,
      name: row("skill") ?? request.title,
      what: "Agents can follow its instructions in any thread.",
      facts: ["Not reviewed."],
      icon: "Zap",
    };
  }
  if (isTeleport(request)) {
    const note = row("note");
    return {
      ...asked,
      action: running ? "Moving to Local" : "Move to Local",
      name: row("thread") ?? request.title,
      what: "Its code changes are copied into your project folder. From then on, it and its loops run on this computer.",
      facts: [
        "It can use your local files and keys.",
        ...(note === undefined ? [] : [`${note}.`]),
      ],
      icon: "Laptop",
    };
  }
  if (isSetupApply(request)) {
    const author = row("shared by");
    return {
      source: asked.source,
      action: `${verb} setup`,
      name: author === undefined ? "Shared with you" : `From ${author}`,
      what: "Changes your settings and installs everything listed here.",
      facts: ["Only apply setups from people you trust."],
      icon: "SlidersHorizontal",
      children: <PrintRows rows={request.rows} />,
    };
  }
  if (isVps(request)) {
    const replaces = row("replaces");
    return {
      source: asked.source,
      action:
        request.verb === "Allow"
          ? running
            ? "Connecting"
            : "Connect"
          : request.verb === "Save"
            ? running
              ? "Saving"
              : "Change"
            : verb,
      name: request.verb === "Save" ? "VPS settings" : "Your VPS",
      what:
        request.verb === "Allow"
          ? "Cloud threads can then run on your own server."
          : request.verb === "Save"
            ? null
            : "New Cloud threads go back to Cloudroom Cloud.",
      facts: replaces === undefined ? [] : [`Replaces ${replaces}.`],
      removes: request.verb === "Disconnect",
      icon: "Server",
      children:
        request.verb === "Save" ? <PrintRows rows={request.rows} /> : undefined,
    };
  }
  return {
    source: asked.source,
    action: verb,
    name: request.title,
    children: <PrintRows rows={request.rows} />,
  };
}
