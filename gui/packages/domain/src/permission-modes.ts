export const permissionModeValues = ["accept-edits", "auto", "full"] as const;
type PermissionMode = (typeof permissionModeValues)[number];

export const permissionModeRank = (mode: PermissionMode): number => permissionModeValues.indexOf(mode);

/** Highest supported mode that does not exceed the inherited permissions. */
export function supportedPermissionMode(ceiling: PermissionMode, modes: readonly PermissionMode[]): PermissionMode | null {
  for (let i = permissionModeRank(ceiling); i >= 0; i--) {
    const mode = permissionModeValues[i]!;
    if (modes.includes(mode)) return mode;
  }
  return null;
}
