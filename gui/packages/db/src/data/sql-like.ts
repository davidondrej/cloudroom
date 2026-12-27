const SQL_LIKE_SPECIAL_CHARS = /[\\_%]/gu;

export function likePrefixPattern(prefix: string): string {
  const escaped = prefix.replace(SQL_LIKE_SPECIAL_CHARS, "\\$&");
  return `${escaped}%`;
}
