import {
  useCallback,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import type { Host } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Input } from "@cloudroom/shared-ui/input";
import { useRenameHost } from "@/hooks/mutations/host-mutations";
import { getMutationErrorMessage } from "@/lib/mutation-errors";

const HOST_NAME_MAX_LENGTH = 100;

interface MachineRenameDialogProps {
  target: Host | null;
  onOpenChange: (open: boolean) => void;
}

export function MachineRenameDialog({
  target,
  onOpenChange,
}: MachineRenameDialogProps) {
  const renameHost = useRenameHost();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const isPointerCoarse = usePointerCoarse();
  const handleOpenAutoFocus = useCallback(
    (event: Event) => {
      event.preventDefault();
      if (isPointerCoarse) return;

      const input = inputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    },
    [isPointerCoarse],
  );
  const errorMessage = renameHost.isError
    ? getMutationErrorMessage({
        error: renameHost.error,
        fallbackMessage: "Couldn't rename the machine.",
      })
    : null;

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !renameHost.isPending) {
          renameHost.reset();
          onOpenChange(false);
        }
      }}
    >
      <DialogContent onOpenAutoFocus={handleOpenAutoFocus}>
        {target ? (
          <MachineRenameDialogContent
            key={target.id}
            target={target}
            pending={renameHost.isPending}
            errorMessage={errorMessage}
            onRename={(host, name) =>
              renameHost.mutate(
                { hostId: host.id, name },
                { onSuccess: () => onOpenChange(false) },
              )
            }
            inputRef={inputRef}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function MachineRenameDialogContent({
  target,
  pending,
  errorMessage,
  onRename,
  inputRef,
}: {
  target: Host;
  pending: boolean;
  errorMessage: string | null;
  onRename: (host: Host, name: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const [nextName, setNextName] = useState(target.name);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const trimmed = nextName.trim();
    if (trimmed.length === 0) return;
    onRename(target, trimmed);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Rename machine</DialogTitle>
        <DialogDescription>
          Choose a new name for {target.name}.
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-2">
          <Input
            ref={inputRef}
            aria-label="Machine name"
            value={nextName}
            maxLength={HOST_NAME_MAX_LENGTH}
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            onChange={(event) => setNextName(event.target.value)}
          />
          {errorMessage !== null ? (
            <p className="text-sm text-destructive">{errorMessage}</p>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="submit"
            disabled={pending || nextName.trim().length === 0}
          >
            Rename machine
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
