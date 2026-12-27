import {
  pendingInteractionRequestedPermissionProfileSchema,
  type PendingInteractionRequestedPermissionProfile,
} from "@cloudroom/plugin-sdk/provider-bridge";

type Nullable<T> = T | null | undefined;
type MacOsAccessInput = Nullable<"none" | "read_only" | "read_write">;

export interface PendingInteractionRequestedPermissionProfileInput {
  network?: Nullable<{
    enabled?: Nullable<boolean>;
  }>;
  fileSystem?: Nullable<{
    read?: Nullable<string[]>;
    write?: Nullable<string[]>;
  }>;
  macos?: Nullable<{
    preferences?: MacOsAccessInput;
    automations?: Nullable<
      | "none"
      | "all"
      | {
          bundleIds?: Nullable<string[]>;
        }
    >;
    launchServices?: Nullable<boolean>;
    accessibility?: Nullable<boolean>;
    calendar?: Nullable<boolean>;
    reminders?: Nullable<boolean>;
    contacts?: MacOsAccessInput;
  }>;
}

function normalizeAutomation(
  raw: NonNullable<
    PendingInteractionRequestedPermissionProfileInput["macos"]
  >["automations"],
): unknown {
  if (raw == null) return "none";
  if (raw === "none" || raw === "all") return raw;
  if (typeof raw === "object") {
    return {
      kind: "bundle_ids" as const,
      bundleIds: raw.bundleIds == null ? [] : raw.bundleIds,
    };
  }
  return raw;
}

function normalizeMacOs(
  raw: PendingInteractionRequestedPermissionProfileInput["macos"],
): unknown {
  if (raw == null) return null;
  if (typeof raw !== "object") return raw;
  return {
    preferences: raw.preferences == null ? "none" : raw.preferences,
    automations: normalizeAutomation(raw.automations),
    launchServices: raw.launchServices == null ? false : raw.launchServices,
    accessibility: raw.accessibility == null ? false : raw.accessibility,
    calendar: raw.calendar == null ? false : raw.calendar,
    reminders: raw.reminders == null ? false : raw.reminders,
    contacts: raw.contacts == null ? "none" : raw.contacts,
  };
}

function normalizeFileSystem(
  raw: PendingInteractionRequestedPermissionProfileInput["fileSystem"],
): unknown {
  if (raw == null) return null;
  if (typeof raw !== "object") return raw;
  return {
    read: raw.read == null ? [] : raw.read,
    write: raw.write == null ? [] : raw.write,
  };
}

function normalizeNetwork(
  raw: PendingInteractionRequestedPermissionProfileInput["network"],
): unknown {
  if (raw == null) return null;
  if (typeof raw !== "object") return raw;
  return {
    enabled: raw.enabled == null ? null : raw.enabled,
  };
}

export function normalizePendingInteractionRequestedPermissionProfile(
  input: PendingInteractionRequestedPermissionProfileInput,
): PendingInteractionRequestedPermissionProfile {
  const candidate =
    input !== null && typeof input === "object"
      ? {
          network: normalizeNetwork(input.network),
          fileSystem: normalizeFileSystem(input.fileSystem),
          macos: normalizeMacOs(input.macos),
        }
      : input;
  return pendingInteractionRequestedPermissionProfileSchema.parse(candidate);
}
