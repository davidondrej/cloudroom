import { useState, type FormEvent } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { Input } from "@cloudroom/shared-ui/input";
import { RenameDialog } from "./RenameDialog";

export interface ThreadSectionRenameDialogTarget {
  id: string;
  name: string;
}

interface ThreadSectionRenameDialogProps {
  errorMessage?: string | null;
  target: ThreadSectionRenameDialogTarget | null;
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
  onRename: (id: string, name: string) => void;
}

interface ThreadSectionRenameFormProps {
  errorMessage?: string | null;
  initialName: string;
  pending: boolean;
  onSubmit: (name: string) => void;
}

export function ThreadSectionRenameDialog({
  errorMessage,
  target,
  pending = false,
  onOpenChange,
  onRename,
}: ThreadSectionRenameDialogProps) {
  return (
    <RenameDialog open={target !== null} onOpenChange={onOpenChange}>
      {target ? (
        <ThreadSectionRenameForm
          key={target.id}
          errorMessage={errorMessage}
          initialName={target.name}
          pending={pending}
          onSubmit={(name) => onRename(target.id, name)}
        />
      ) : null}
    </RenameDialog>
  );
}

function ThreadSectionRenameForm({
  errorMessage,
  initialName,
  pending,
  onSubmit,
}: ThreadSectionRenameFormProps) {
  const [name, setName] = useState(initialName);
  const [validationMessage, setValidationMessage] = useState<string | null>(
    null,
  );
  const [hiddenErrorMessage, setHiddenErrorMessage] = useState<string | null>(
    null,
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationMessage("Section name cannot be empty.");
      return;
    }

    setHiddenErrorMessage(null);
    onSubmit(trimmedName);
  };

  const displayedServerMessage =
    errorMessage && hiddenErrorMessage !== errorMessage ? errorMessage : null;
  const displayedMessage = validationMessage ?? displayedServerMessage;

  return (
    <>
      <DialogHeader>
        <DialogTitle>Rename section</DialogTitle>
        <DialogDescription>
          Choose a new name for this section.
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={handleSubmit}>
        <div className="space-y-2">
          <Input
            aria-label="Section name"
            value={name}
            autoCapitalize="sentences"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            onChange={(event) => {
              setName(event.target.value);
              setHiddenErrorMessage(errorMessage ?? null);
              setValidationMessage(null);
            }}
          />
          {displayedMessage ? (
            <p className="text-sm text-destructive">{displayedMessage}</p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="submit" disabled={pending}>
            Rename section
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
