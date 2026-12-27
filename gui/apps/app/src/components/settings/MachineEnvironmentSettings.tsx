import { Icon } from "@cloudroom/shared-ui/icon";
import { useState } from "react";
import { Switch } from "@cloudroom/shared-ui/switch";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  machineEnvironmentSetSchema,
  type MachineEnvironmentList,
  type MachineEnvironmentVariable,
} from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { sdk } from "@/lib/net/sdk";
import {
  SettingsBadge,
  SettingsSection,
} from "@/components/ui/settings-section";
import { invalidateSystemConfig } from "@/hooks/cache-owners/system-cache-effects";
import { machineEnvironmentQueryKey } from "@/hooks/queries/query-keys";

const ROW_GRID_CLASS =
  "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]";
const INVALID_NAME_MESSAGE =
  "Use uppercase letters, numbers, and underscores; start with a letter or underscore.";

type DraftRow = Omit<MachineEnvironmentVariable, "value"> & {
  id: string;
  existing: boolean;
  value: string | null;
};

function validateRows(rows: readonly DraftRow[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.name) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  }
  return rows.map((row) => {
    if (!row.name) return { isName: true, message: "Enter a variable name." };
    if ((counts.get(row.name) ?? 0) > 1) {
      return { isName: true, message: "Variable name already exists." };
    }
    const result = machineEnvironmentSetSchema.safeParse({
      name: row.name,
      value: row.value ?? "",
      note: row.note,
    });
    if (result.success) return null;
    const issue = result.error.issues[0];
    if (issue?.path[0] === "name") {
      return { isName: true, message: INVALID_NAME_MESSAGE };
    }
    return {
      isName: false,
      message:
        issue?.code === "too_big"
          ? "Value must be 65,536 characters or fewer."
          : (issue?.message ?? INVALID_NAME_MESSAGE),
    };
  });
}

function updateIdSet(
  current: ReadonlySet<string>,
  id: string,
  action: "add" | "delete" | "toggle",
) {
  const next = new Set(current);
  if (action === "add") next.add(id);
  else if (action === "delete" || next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function MachineEnvironmentSettings() {
  const queryClient = useQueryClient();
  const settings = useSystemConfig().data?.generalSettings;
  const updateSettings = useUpdateGeneralSettings();
  const query = useQuery({
    queryKey: machineEnvironmentQueryKey(),
    queryFn: () => sdk.system.machineEnvironment(),
  });
  return (
    <MachineEnvironmentSettingsContent
      environment={query.data ?? null}
      loadFailed={query.isError}
      gitCredentialsEnabled={settings?.machineGitCredentialsEnabled ?? true}
      gitSwitchDisabled={!settings || updateSettings.isPending}
      onSave={async (rows) => {
        await sdk.system.replaceMachineEnvironment({
          variables: rows.map(({ name, value, note }) => ({
            name,
            value,
            note,
          })),
        });
      }}
      onSaved={async () => {
        await query.refetch();
        invalidateSystemConfig({ queryClient });
      }}
      onSaveFailed={() => void query.refetch()}
      onSetGitCredentials={(enabled) => {
        if (!settings) return;
        updateSettings.mutate(
          { ...settings, machineGitCredentialsEnabled: enabled },
          { onSuccess: () => void query.refetch() },
        );
      }}
    />
  );
}

export function MachineEnvironmentSettingsContent({
  environment,
  loadFailed = false,
  gitCredentialsEnabled,
  gitSwitchDisabled = false,
  onSave,
  onSaved,
  onSaveFailed,
  onSetGitCredentials,
}: {
  environment: MachineEnvironmentList | null;
  loadFailed?: boolean;
  gitCredentialsEnabled: boolean;
  gitSwitchDisabled?: boolean;
  onSave: (rows: readonly DraftRow[]) => Promise<void>;
  onSaved?: () => void | Promise<void>;
  onSaveFailed?: () => void;
  onSetGitCredentials: (enabled: boolean) => void;
}) {
  const [draft, setDraft] = useState<DraftRow[] | null>(null);
  const [visible, setVisible] = useState<Set<string>>(() => new Set());
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const rows: DraftRow[] =
    draft ??
    (environment?.variables ?? []).map((row) => ({
      ...row,
      id: row.name,
      existing: true,
    }));
  const issues = validateRows(rows);
  const hasIssues = issues.some(Boolean);
  const resetEdits = () => {
    setDraft(null);
    setVisible(new Set());
    setTouched(new Set());
    setError(null);
  };
  const mutation = useMutation({
    mutationFn: async (snapshot: readonly DraftRow[]) => {
      await onSave(snapshot);
      await Promise.resolve(onSaved?.()).catch(() => undefined);
    },
    onSuccess: resetEdits,
    onError: () => {
      onSaveFailed?.();
      setError(
        "Some changes could not be saved. Your edits are retained; try saving again.",
      );
    },
  });
  const disabled = environment === null || mutation.isPending;
  const change = (id: string, patch: Partial<DraftRow>) => {
    setDraft(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setError(null);
  };
  const gitStatus = environment?.builtInGit?.status;
  const gitDisabled = !gitCredentialsEnabled;
  const gitMissing = gitStatus === "not logged in";

  return (
    <SettingsSection
      title="Machine environment"
      description="Configuration for machines provisioned by plugins."
      bodyClassName="space-y-3 rounded-none border-0 bg-transparent p-0"
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            setDraft([
              ...rows,
              {
                id: crypto.randomUUID(),
                existing: false,
                name: "",
                value: "",
                secret: true,
                note: null,
              },
            ]);
            setError(null);
          }}
        >
          Add variable
        </Button>
      }
    >
      <div className="space-y-5">
        {!rows.some((row) => row.name === "GH_TOKEN") && (
          <div className="space-y-2">
            <div className={ROW_GRID_CLASS}>
              <Input
                className={cn(
                  "col-span-2 font-mono sm:col-span-1",
                  gitDisabled && "opacity-50",
                )}
                aria-label="Automatic variable name"
                value="GH_TOKEN"
                readOnly
              />
              <Input
                className={cn("font-mono", gitDisabled && "opacity-50")}
                aria-label="Automatic GH_TOKEN value"
                value={gitStatus === "logged in" ? "••••••••" : ""}
                placeholder={
                  gitStatus === "disabled"
                    ? "Disabled"
                    : gitMissing
                      ? "Not available"
                      : "Checking…"
                }
                readOnly
              />
              <div className="flex size-8 items-center justify-center">
                <Switch
                  aria-label="Automatic GH_TOKEN"
                  checked={gitCredentialsEnabled}
                  disabled={gitSwitchDisabled}
                  onCheckedChange={onSetGitCredentials}
                />
              </div>
            </div>
            <p
              className={cn(
                "flex min-w-0 items-center gap-1.5 text-xs",
                gitDisabled && "opacity-50",
              )}
            >
              <SettingsBadge>Automatic</SettingsBadge>
              <span
                role={gitMissing ? "alert" : "status"}
                className={cn(
                  "min-w-0 truncate",
                  gitMissing
                    ? "text-destructive-text"
                    : "text-subtle-foreground",
                )}
              >
                {gitMissing ? (
                  "GitHub is not logged in. Run gh auth login on the server, or add your own GH_TOKEN."
                ) : gitStatus === "logged in" ? (
                  <>
                    Generated using{" "}
                    <code>gh auth token --hostname github.com</code>.
                  </>
                ) : gitStatus === "disabled" ? (
                  "Disabled — no automatic GitHub credentials are sent to machines."
                ) : gitStatus === "overridden" ? (
                  "The server’s GitHub login will be used after saving."
                ) : (
                  "Checking the server’s GitHub login…"
                )}
              </span>
            </p>
          </div>
        )}
        {rows.map((row, index) => {
          const issue = issues[index] ?? null;
          const isTouched = touched.has(row.id);
          const revealed = visible.has(row.id);
          return (
            <div key={row.id} className="space-y-2">
              <div className={ROW_GRID_CLASS}>
                <Input
                  className="col-span-2 font-mono sm:col-span-1"
                  aria-label={`Variable name ${index + 1}`}
                  placeholder="KEY"
                  value={row.name}
                  disabled={disabled}
                  readOnly={row.existing}
                  aria-invalid={Boolean(issue?.isName && isTouched)}
                  onBlur={() =>
                    setTouched((current) => updateIdSet(current, row.id, "add"))
                  }
                  onChange={(event) =>
                    change(row.id, { name: event.target.value })
                  }
                />
                <div className="relative min-w-0">
                  <Input
                    className="min-w-0 pr-9 font-mono"
                    aria-label={`Value for ${row.name || `variable ${index + 1}`}`}
                    aria-invalid={issue !== null && !issue.isName}
                    type={revealed ? "text" : "password"}
                    placeholder={
                      row.value === null
                        ? "Saved secret · enter to replace"
                        : "VALUE"
                    }
                    value={row.value ?? ""}
                    autoComplete="off"
                    disabled={disabled}
                    onChange={(event) =>
                      change(row.id, { value: event.target.value })
                    }
                  />
                  <Button
                    size="icon"
                    variant="ghost"
                    className="absolute inset-y-0 right-0 my-auto size-8 text-subtle-foreground"
                    aria-label={`${revealed ? "Hide" : "Show"} ${row.name || "value"}`}
                    disabled={disabled || row.value === null}
                    onClick={() =>
                      setVisible((current) =>
                        updateIdSet(current, row.id, "toggle"),
                      )
                    }
                  >
                    <Icon
                      name={revealed ? "EyeOff" : "Eye"}
                      className="size-4"
                    />
                  </Button>
                </div>
                <Button
                  size="icon"
                  className="size-8 text-subtle-foreground hover:text-destructive-text"
                  variant="ghost"
                  aria-label={`Remove ${row.name || "variable"}`}
                  disabled={disabled}
                  onClick={() => {
                    setDraft(rows.filter((entry) => entry.id !== row.id));
                    setVisible((current) =>
                      updateIdSet(current, row.id, "delete"),
                    );
                    setTouched((current) =>
                      updateIdSet(current, row.id, "delete"),
                    );
                    setError(null);
                  }}
                >
                  <Icon name="X" className="size-4" />
                </Button>
              </div>
              {row.name === "GH_TOKEN" && (
                <p className="text-xs text-subtle-foreground">
                  Overrides the automatic token from the server’s GitHub login.
                </p>
              )}
              {row.note && (
                <p className="text-xs text-subtle-foreground">{row.note}</p>
              )}
              {issue !== null && (!issue.isName || isTouched) && (
                <p role="alert" className="text-xs text-destructive-text">
                  {issue.message}
                </p>
              )}
            </div>
          );
        })}
      </div>
      {loadFailed && (
        <p role="alert" className="text-xs text-destructive-text">
          Could not load machine variables. Try refreshing this page.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive-text">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {draft !== null && (
          <Button
            size="sm"
            variant="ghost"
            disabled={mutation.isPending}
            onClick={resetEdits}
          >
            Discard changes
          </Button>
        )}
        <Button
          size="sm"
          disabled={disabled || draft === null || hasIssues}
          onClick={() => {
            if (!disabled && draft !== null && !hasIssues) {
              mutation.mutate(rows);
            }
          }}
        >
          {mutation.isPending ? "Saving…" : "Save variables"}
        </Button>
      </div>
    </SettingsSection>
  );
}
