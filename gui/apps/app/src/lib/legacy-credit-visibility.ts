type LinkedCloudAccount = {
  account?: { id: string } | null;
  signedOut?: boolean;
  selfHosted?: boolean;
};

/** Existing linked-provider usage is not a bapX plan allowance. Keep it off
 * loop-only cards or unrelated account contexts. */
export function legacyThreadUsageAccountId(
  account: LinkedCloudAccount | undefined,
  hasPurpose: boolean,
): string | null {
  return hasPurpose && account?.account && account.signedOut !== true && account.selfHosted !== true
    ? account.account.id
    : null;
}
