// An agent or room-cli asked to install or update a plugin, or to install a
// skill from skills.sh. Only a click here runs it (ADR 0260): the server holds
// the request until a person answers, and it says what the request would do.
// This only prints that.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { appToast } from "@/components/ui/app-toast.js";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import { humanClickRequestsQueryKey } from "@/hooks/queries/query-keys";
import { PluginRequestPrint, type PluginRequest } from "./PluginPrint";

interface ClickRequest {
  id: string;
  action: string;
  title: string;
  verb: "Install" | "Update" | "Teleport" | "Apply" | "Allow" | "Save" | "Disconnect";
  rows: { label: string; value: string }[];
  /** Plugin installs and updates only. */
  plugin?: PluginRequest;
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
  const approve = () => answer.mutate({ request: shown, approve: true });
  const decline = () => answer.mutate({ request: shown, approve: false });
  const onOpenChange = (open: boolean) => {
    if (!open && !answer.isPending) decline();
  };
  if (shown.plugin !== undefined) {
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent
          hideCloseButton
          data-testid="human-click-request"
          // Focus lands on the popup, not a button: a key pressed mid-typing must not answer it unread.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (event.currentTarget instanceof HTMLElement)
              event.currentTarget.focus();
          }}
          className="max-w-[424px] gap-0 border-0 bg-transparent shadow-none outline-none focus-visible:outline-none md:p-0"
        >
          <PluginRequestPrint
            key={shown.id}
            plugin={shown.plugin}
            verb={shown.verb}
            pendingVerb={PENDING_VERB[shown.verb]}
            pending={answer.isPending && answer.variables.approve}
            answering={answer.isPending}
            armed={armedId === shown.id}
            details={[
              {
                label: "asked by",
                value: shown.askedBy ?? "an agent or room-cli",
              },
              ...shown.rows,
            ]}
            onApprove={approve}
            onDecline={decline}
          />
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="human-click-request">
        <DialogHeader>
          <DialogTitle>{shown.title}</DialogTitle>
          <DialogDescription>
            {isVps(shown)
              ? `${shown.askedBy === null ? "An agent or room-cli" : `The agent in "${shown.askedBy}"`} wants to ${shown.verb === "Allow" ? "connect a VPS" : shown.verb === "Disconnect" ? "disconnect your VPS" : "update VPS settings"}.`
              : `${shown.askedBy === null ? "An agent or room-cli" : `The agent in "${shown.askedBy}"`} asked for this. Nothing happens until you click ${shown.verb}.`}
          </DialogDescription>
        </DialogHeader>
        {shown.rows.length > 0 ? (
          <dl className="space-y-1 rounded-md border border-border bg-muted/30 px-3 py-2">
            {shown.rows.map((row) => (
              <div key={row.label} className="flex gap-2">
                <dt className="w-28 shrink-0 text-2xs text-subtle-foreground">
                  {row.label}
                </dt>
                <dd className="min-w-0 break-all font-mono text-2xs text-foreground">
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {isVps(shown) ? null : isTeleport(shown) ? (
          <p className="text-2xs leading-snug text-subtle-foreground">
            Moving to Local copies cloud code changes into your project folder.
            Later turns and loop runs will run directly on this computer with
            access to your local files and keys.
          </p>
        ) : isSkill(shown) ? (
          <p className="text-2xs leading-snug text-subtle-foreground">
            Agents follow a skill's instructions in any thread. Only install
            from sources you trust.
          </p>
        ) : isSetupApply(shown) ? (
          <p className="text-2xs leading-snug text-subtle-foreground">
            Applying this setup updates your settings, installs the listed
            plugins and skills, and saves any listed Cloud environment config.
            Only apply setups from people you trust.
          </p>
        ) : null}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={answer.isPending}
            onClick={decline}
          >
            Decline
          </Button>
          <Button
            disabled={answer.isPending || armedId !== shown.id}
            onClick={approve}
          >
            {answer.isPending && answer.variables?.approve
              ? `${PENDING_VERB[shown.verb]}…`
              : shown.verb}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
