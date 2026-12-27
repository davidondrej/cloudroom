import { useId, useState, type FormEvent } from "react";
import {
  deriveProjectNameFromPath,
  getProjectPathValidationMessage,
  normalizeProjectPathInput,
  type Host,
} from "@cloudroom/domain";
import type { HostPlatform } from "@cloudroom/host-daemon-contract";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { RemotePathBrowser } from "@/components/dialogs/RemotePathBrowser";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import { selectHosts } from "@/hooks/queries/host-queries";

export type ProjectPathDialogTarget =
  | { kind: "create" }
  | {
      kind: "update";
      projectId: string;
      projectName: string;
      currentPath: string;
    }
  | { kind: "add-source"; projectId: string; projectName: string };

export type ProjectPathDialogSubmitHandler = (
  target: ProjectPathDialogTarget,
  path: string,
  hostId: string | null,
) => Promise<void> | void;

interface ProjectPathDialogContentProps {
  target: ProjectPathDialogTarget;
  pending: boolean;
  platform: HostPlatform | null;
  hostId: string | null;
  hostName: string | null;
  hosts?: readonly Host[];
  onSubmit: ProjectPathDialogSubmitHandler;
}

interface ProjectPathDialogProps extends Omit<
  ProjectPathDialogContentProps,
  "target" | "pending"
> {
  target: ProjectPathDialogTarget | null;
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
}

const DIALOG_COPY: Record<
  ProjectPathDialogTarget["kind"],
  { title: string; submitLabel: string }
> = {
  create: { title: "Add project", submitLabel: "Add project" },
  update: { title: "Update project path", submitLabel: "Save path" },
  "add-source": { title: "Add project source", submitLabel: "Add source" },
};

function describePlatformPath(
  platform: HostPlatform | null,
  hostName: string | null,
): { description: string; placeholder: string } {
  const onHost = hostName ? ` on ${hostName}` : "";
  if (platform === "win32") {
    return {
      description: `Enter an absolute Windows path${onHost} to the project folder, such as C:\\Users\\me\\repo.`,
      placeholder: "C:\\path\\to\\project",
    };
  }
  return {
    description:
      platform === "wsl"
        ? `Enter an absolute WSL path${onHost} to the project folder, such as /home/me/repo or /mnt/c/...`
        : `Enter an absolute path${onHost} to the project folder.`,
    placeholder: "/path/to/project",
  };
}

export function ProjectPathDialog({
  target,
  pending = false,
  platform,
  hostId,
  hostName,
  hosts,
  onOpenChange,
  onSubmit,
}: ProjectPathDialogProps) {
  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        {target ? (
          <ProjectPathDialogContent
            key={
              target.kind === "create"
                ? "create"
                : `${target.kind}:${target.projectId}`
            }
            target={target}
            pending={pending}
            platform={platform}
            hostId={hostId}
            hostName={hostName}
            hosts={hosts}
            onSubmit={onSubmit}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function ProjectPathDialogContent({
  target,
  pending,
  platform,
  hostId,
  hostName,
  hosts,
  onSubmit,
}: ProjectPathDialogContentProps) {
  const inputId = useId();
  const isPointerCoarse = usePointerCoarse();

  const machineOptions =
    target.kind === "create" && hosts !== undefined
      ? selectHosts(hosts, "all")
      : undefined;
  const firstConnectedHostId =
    machineOptions?.find((host) => host.status === "connected")?.id ?? null;

  // Keep the host the dialog opened with for update/add-source so a primary-host
  // disconnect mid-dialog never silently submits to a different machine.
  const [pickedHostId, setPickedHostId] = useState<string | null>(
    hostId ?? firstConnectedHostId,
  );
  const selectedHostId =
    machineOptions === undefined ||
    machineOptions.some(
      (host) => host.id === pickedHostId && host.status === "connected",
    )
      ? pickedHostId
      : firstConnectedHostId;

  const selectedHost = machineOptions?.find(
    (host) => host.id === selectedHostId,
  );
  const selectedHostName = selectedHost?.name ?? hostName;
  const selectedHostConnected =
    selectedHost === undefined || selectedHost.status === "connected";
  const showMachinePicker = (machineOptions?.length ?? 0) > 1;
  const noMachineAvailable =
    machineOptions !== undefined && selectedHostId === null;

  const [manualPath, setManualPath] = useState(
    target.kind === "update" ? target.currentPath : "",
  );
  const [browserState, setBrowserState] = useState<{
    hostId: string | null;
    directory: string | null;
  }>({
    hostId: selectedHostId,
    directory: target.kind === "update" ? target.currentPath : null,
  });
  const [validationError, setValidationError] = useState<{
    path: string | null;
    message: string;
  } | null>(null);

  const browserDirectory =
    browserState.hostId === selectedHostId ? browserState.directory : null;
  const selectedPath = selectedHostId
    ? browserDirectory
    : normalizeProjectPathInput(manualPath) || null;
  const derivedProjectName = selectedPath
    ? deriveProjectNameFromPath(selectedPath)
    : "";
  const validationMessage =
    validationError?.path === selectedPath ? validationError.message : null;

  const copy = DIALOG_COPY[target.kind];
  const platformCopy = describePlatformPath(platform, selectedHostName);
  const placeholder =
    target.kind === "update"
      ? target.currentPath || platformCopy.placeholder
      : platformCopy.placeholder;
  const description = selectedHostId
    ? `Browse to the project folder${selectedHostName ? ` on ${selectedHostName}` : ""}, or edit the path directly.`
    : noMachineAvailable
      ? "No machine is online. Start one to choose a project folder."
      : platformCopy.description;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;

    const normalizedPath = selectedPath
      ? normalizeProjectPathInput(selectedPath)
      : "";
    const error = !selectedPath
      ? "Choose a project folder."
      : (getProjectPathValidationMessage(normalizedPath) ??
        (target.kind === "create" && !deriveProjectNameFromPath(normalizedPath)
          ? "Could not derive a project name from that path."
          : null));

    if (error) {
      setValidationError({ path: selectedPath, message: error });
      return;
    }

    setValidationError(null);
    void onSubmit(target, normalizedPath, selectedHostId);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <form className="min-w-0 space-y-4" onSubmit={handleSubmit}>
        {showMachinePicker && machineOptions ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={pending}>
              <Button
                type="button"
                variant="outline"
                aria-label="Machine"
                disabled={pending}
                className="w-full justify-between font-normal"
              >
                <span className="flex min-w-0 items-center gap-2">
                  {selectedHost ? (
                    <MachineStatusDot connected={selectedHostConnected} />
                  ) : null}
                  <span className="min-w-0 truncate">
                    {selectedHost?.name ?? "Select a machine"}
                  </span>
                </span>
                <Icon
                  name="ChevronDown"
                  className="size-4 shrink-0 text-muted-foreground"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              mobileTitle="Machine"
              className="max-h-72 w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto"
            >
              {machineOptions.map((host) => {
                const connected = host.status === "connected";
                return (
                  <DropdownMenuItem
                    key={host.id}
                    disabled={!connected}
                    className="flex items-center gap-2"
                    onSelect={() => {
                      if (!connected) return;
                      setPickedHostId(host.id);
                      setBrowserState({ hostId: host.id, directory: null });
                    }}
                  >
                    <MachineStatusDot connected={connected} />
                    <span className="min-w-0 flex-1 truncate">{host.name}</span>
                    {!connected ? (
                      <span className="shrink-0 text-xs text-subtle-foreground">
                        Offline
                      </span>
                    ) : null}
                    <Icon
                      name="Check"
                      className={cn(
                        "size-4 shrink-0",
                        host.id === selectedHostId
                          ? "opacity-100"
                          : "opacity-0",
                      )}
                    />
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        {selectedHostId ? (
          <RemotePathBrowser
            key={selectedHostId}
            hostId={selectedHostId}
            initialPath={target.kind === "update" ? target.currentPath : null}
            allowCreateFolder={target.kind === "create"}
            onDirectoryChange={(directory) =>
              setBrowserState({ hostId: selectedHostId, directory })
            }
            disabled={pending || !selectedHostConnected}
          />
        ) : noMachineAvailable ? (
          <p className="rounded-md border px-3 py-6 text-center text-sm text-muted-foreground">
            Every machine is offline. Bring one online to browse its folders.
          </p>
        ) : (
          <Input
            id={inputId}
            aria-label="Project path"
            value={manualPath}
            autoFocus={!isPointerCoarse}
            disabled={pending}
            placeholder={placeholder}
            onChange={(event) => setManualPath(event.target.value)}
          />
        )}

        {(target.kind === "create" && derivedProjectName) ||
        validationMessage ? (
          <div className="space-y-1">
            {target.kind === "create" && derivedProjectName ? (
              <p className="flex min-w-0 gap-1 text-sm text-muted-foreground">
                <span className="shrink-0">Project name:</span>
                <span className="min-w-0 truncate font-medium text-foreground">
                  {derivedProjectName}
                </span>
              </p>
            ) : null}
            {validationMessage ? (
              <p className="text-sm text-destructive">{validationMessage}</p>
            ) : null}
          </div>
        ) : null}

        <DialogFooter>
          <Button
            type="submit"
            disabled={
              pending ||
              !selectedPath ||
              !selectedHostConnected ||
              noMachineAvailable
            }
          >
            {copy.submitLabel}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
