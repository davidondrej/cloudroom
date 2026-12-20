import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  getProjectPathValidationMessage,
  normalizeProjectPathInput,
  type ProjectSource,
} from "@cloudroom/domain";
import { RoomHttpError } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  InlinePathEditor,
  RemotePathBrowser,
} from "@/components/dialogs/RemotePathBrowser";
import { useAddProjectSource } from "@/hooks/mutations/project-mutations";
import {
  isHostPathMissing,
  useHostPathExistence,
} from "@/hooks/queries/host-path-queries";
import { useHostCloneDefaultPath } from "@/hooks/queries/host-queries";
import { getMutationErrorMessage } from "@/lib/mutation-errors";

export interface ProjectMachineSetupDialogTarget {
  projectId: string;
  projectName: string;
  gitRemoteUrl: string | null;
  hostId: string;
  hostName: string;
}

export interface ProjectMachineSetupCompletion {
  hostId: string;
  source: ProjectSource;
}

type SetupOption = "clone" | "folder";

export function ProjectMachineSetupDialog({
  target,
  onOpenChange,
  onComplete,
}: {
  target: ProjectMachineSetupDialogTarget | null;
  onOpenChange: (open: boolean) => void;
  onComplete: (completion: ProjectMachineSetupCompletion) => void;
}) {
  const addSource = useAddProjectSource();
  const targetKey = target ? `${target.projectId}:${target.hostId}` : null;
  const resetAddSource = addSource.reset;
  useEffect(() => {
    resetAddSource();
  }, [resetAddSource, targetKey]);

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && addSource.isPending) return;
        onOpenChange(open);
      }}
    >
      <DialogContent>
        {target ? (
          <ProjectMachineSetupDialogContent
            key={targetKey}
            target={target}
            addSource={addSource}
            onClose={() => onOpenChange(false)}
            onComplete={onComplete}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ProjectMachineSetupDialogContent({
  target,
  addSource,
  onClose,
  onComplete,
}: {
  target: ProjectMachineSetupDialogTarget;
  addSource: ReturnType<typeof useAddProjectSource>;
  onClose: () => void;
  onComplete: (completion: ProjectMachineSetupCompletion) => void;
}) {
  const hasRemote = target.gitRemoteUrl !== null;
  const [option, setOption] = useState<SetupOption>(
    hasRemote ? "clone" : "folder",
  );
  const [customClonePath, setCustomClonePath] = useState<string | null>(null);
  const [cloneEdit, setCloneEdit] = useState<string | null>(null);
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [validationMessage, setValidationMessage] = useState<string | null>(
    null,
  );

  const defaultClonePath = useHostCloneDefaultPath(
    target.hostId,
    target.projectId,
    { enabled: hasRemote },
  ).data;
  const clonePath = customClonePath ?? defaultClonePath ?? null;
  const effectiveClonePath =
    (cloneEdit !== null ? normalizeProjectPathInput(cloneEdit) : "") ||
    clonePath;

  const folderExistence = useHostPathExistence(
    option === "folder" ? target.hostId : null,
    folderPath !== null ? [folderPath] : [],
  );

  const pending = addSource.isPending;

  const handleFolderChange = useCallback((directory: string | null) => {
    setFolderPath(directory);
    setValidationMessage(null);
  }, []);

  const selectOption = (next: SetupOption) => {
    if (pending || option === next) return;
    setOption(next);
    setCloneEdit(null);
    if (next !== "folder") setFolderPath(null);
    setValidationMessage(null);
    addSource.reset();
  };

  const commitCloneEdit = () => {
    if (cloneEdit === null) return;
    const normalized = normalizeProjectPathInput(cloneEdit);
    setCloneEdit(null);
    if (!normalized) return;
    setCustomClonePath(normalized);
    setValidationMessage(null);
    addSource.reset();
  };

  const submit = (request: Parameters<typeof addSource.mutate>[0]) => {
    addSource.mutate(request, {
      onSuccess: (source) => onComplete({ hostId: target.hostId, source }),
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setValidationMessage(null);

    if (option === "clone") {
      const draft =
        cloneEdit !== null ? normalizeProjectPathInput(cloneEdit) : "";
      const nextCustom = draft || customClonePath;
      if (cloneEdit !== null) {
        setCloneEdit(null);
        if (draft) setCustomClonePath(draft);
      }
      const pathError =
        nextCustom !== null
          ? getProjectPathValidationMessage(nextCustom)
          : null;
      if (pathError) {
        setValidationMessage(pathError);
        return;
      }
      submit({
        projectId: target.projectId,
        request: {
          type: "clone",
          hostId: target.hostId,
          ...(nextCustom !== null ? { targetPath: nextCustom } : {}),
        },
      });
      return;
    }

    if (folderPath === null) {
      setValidationMessage("Choose a folder.");
      return;
    }
    if (isHostPathMissing(folderExistence, folderPath)) {
      setValidationMessage(
        `That folder no longer exists on ${target.hostName}.`,
      );
      return;
    }
    submit({
      projectId: target.projectId,
      request: { type: "local_path", hostId: target.hostId, path: folderPath },
    });
  };

  const errorMessage = addSource.isError
    ? getMutationErrorMessage({
        error: addSource.error,
        fallbackMessage: `Couldn't set up ${target.projectName} on ${target.hostName}.`,
      })
    : null;
  const isTargetNotEmpty =
    addSource.error instanceof RoomHttpError &&
    addSource.error.code === "target_not_empty";

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          Set up {target.projectName} on {target.hostName}
        </DialogTitle>
        <DialogDescription>
          {target.hostName} doesn't have this project yet.{" "}
          {hasRemote
            ? "Pick how to get it there"
            : `Point at the project folder on ${target.hostName}`}{" "}
          — this happens once.
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={handleSubmit}>
        {hasRemote ? (
          <div
            role="radiogroup"
            aria-label="Setup method"
            className="flex flex-col gap-2"
          >
            <SetupOptionCard
              selected={option === "clone"}
              disabled={pending}
              onSelect={() => selectOption("clone")}
              title="Clone from the project remote"
            >
              <p className="break-all text-xs text-muted-foreground">
                {target.gitRemoteUrl}
              </p>
              {option === "clone" ? (
                cloneEdit !== null ? (
                  <div className="flex items-center gap-1">
                    <InlinePathEditor
                      ariaLabel="Clone destination"
                      submitLabel="Use this destination"
                      value={cloneEdit}
                      placeholder={defaultClonePath ?? "/path/to/checkout"}
                      disabled={pending}
                      autoFocus
                      onChange={setCloneEdit}
                      onCommit={commitCloneEdit}
                      onCancel={() => setCloneEdit(null)}
                    />
                  </div>
                ) : (
                  <p className="break-all text-xs text-muted-foreground">
                    into{" "}
                    <span className="text-foreground">{clonePath ?? "…"}</span>{" "}
                    <button
                      type="button"
                      className="text-foreground underline underline-offset-2 disabled:opacity-50"
                      disabled={pending}
                      onClick={() => setCloneEdit(clonePath ?? "")}
                    >
                      change
                    </button>
                  </p>
                )
              ) : null}
            </SetupOptionCard>
            <SetupOptionCard
              selected={option === "folder"}
              disabled={pending}
              onSelect={() => selectOption("folder")}
              title={`Use an existing folder on ${target.hostName}`}
            >
              <p className="text-xs text-muted-foreground">
                Browse {target.hostName}'s files and point at a checkout you
                already have.
              </p>
            </SetupOptionCard>
          </div>
        ) : null}

        {option === "folder" ? (
          <RemotePathBrowser
            hostId={target.hostId}
            allowCreateFolder={false}
            onDirectoryChange={handleFolderChange}
            disabled={pending}
          />
        ) : null}

        {pending && option === "clone" ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Icon name="Spinner" className="size-4 shrink-0 animate-spin" />
            Cloning onto {target.hostName}… This can take a while.
          </p>
        ) : null}

        {validationMessage ? (
          <p className="text-sm text-destructive">{validationMessage}</p>
        ) : null}

        {errorMessage ? (
          <div className="space-y-1">
            <p className="whitespace-pre-wrap break-words text-sm text-destructive">
              {errorMessage}
            </p>
            {isTargetNotEmpty ? (
              <p className="text-sm text-muted-foreground">
                Pick a different destination, or use the existing-folder option
                to point at what's already there.
              </p>
            ) : null}
          </div>
        ) : null}

        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={pending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={
              pending ||
              (option === "clone"
                ? effectiveClonePath === null
                : folderPath === null)
            }
          >
            {option === "clone" ? "Clone & continue" : "Use folder & continue"}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

function SetupOptionCard({
  selected,
  disabled,
  onSelect,
  title,
  children,
}: {
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
  title: string;
  children: ReactNode;
}) {
  return (
    <div
      role="radio"
      aria-checked={selected}
      aria-label={title}
      tabIndex={disabled ? -1 : 0}
      className={cn(
        "flex items-start gap-3 rounded-xl border p-3.5",
        selected
          ? "border-foreground/35 bg-foreground/[0.06]"
          : "border-border",
        !disabled && "cursor-pointer",
      )}
      onClick={() => !disabled && onSelect()}
      onKeyDown={(event) => {
        if (disabled || event.target !== event.currentTarget) return;
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      <span
        aria-hidden
        className={cn(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
          selected ? "border-foreground" : "border-muted-foreground",
        )}
      >
        {selected ? (
          <span className="size-2 rounded-full bg-foreground" />
        ) : null}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-sm font-medium">{title}</p>
        {children}
      </div>
    </div>
  );
}
