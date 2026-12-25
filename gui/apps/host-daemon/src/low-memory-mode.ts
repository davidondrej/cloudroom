/**
 * Reversible npx memory profile. The launcher defaults it to "on"; all other
 * builds keep the upstream behavior unless it is explicitly enabled.
 */
export function isCloudroomLowMemoryMode(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.BB_CLOUDROOM_LOW_MEMORY?.trim().toLowerCase();
  return value === "on" || value === "1" || value === "true";
}
