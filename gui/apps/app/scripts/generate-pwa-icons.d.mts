export function isMatchingIconPng(
  existing: Uint8Array,
  width: number,
  height: number,
  rgba: Uint8Array,
): boolean;

export function syncPwaIcons(options: {
  logoPath: string;
  publicDir: string;
  checkOnly?: boolean;
}): Promise<string[]>;
