const BASE62_CHARS =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MIN_RANK = 0;
const MAX_RANK = BASE62_CHARS.length - 1;

const CHAR_TO_RANK = new Map<string, number>();
for (let i = 0; i < BASE62_CHARS.length; i += 1) {
  CHAR_TO_RANK.set(BASE62_CHARS[i]!, i);
}

function rankToChar(rank: number): string {
  const ch = BASE62_CHARS[rank];
  if (ch === undefined) {
    throw new Error(`Invalid order key digit index: ${rank}`);
  }
  return ch;
}

function validateOrderKey(key: string): void {
  if (key.length === 0) {
    throw new Error("Order key cannot be empty");
  }
  for (let i = 0; i < key.length; i += 1) {
    const ch = key[i]!;
    if (!CHAR_TO_RANK.has(ch)) {
      throw new Error(`Invalid order key digit: ${ch}`);
    }
  }
}

function rankAt(key: string | null, pos: number, defaultRank: number): number {
  if (key === null || pos >= key.length) {
    return defaultRank;
  }
  const ch = key[pos]!;
  const rank = CHAR_TO_RANK.get(ch);
  if (rank === undefined) {
    throw new Error(`Invalid order key digit: ${ch}`);
  }
  return rank;
}

export function createOrderKeyBetween(args: {
  nextKey: string | null;
  previousKey: string | null;
}): string {
  const { previousKey, nextKey } = args;
  if (previousKey !== null) validateOrderKey(previousKey);
  if (nextKey !== null) validateOrderKey(nextKey);
  if (previousKey !== null && nextKey !== null && previousKey >= nextKey) {
    throw new Error("Previous order key must sort before next order key");
  }

  let acc = "";
  for (let pos = 0; ; pos += 1) {
    const low = rankAt(previousKey, pos, MIN_RANK);
    const high = rankAt(nextKey, pos, MAX_RANK);
    if (high - low > 1) {
      const mid = (low + high) >> 1;
      const generated = acc + rankToChar(mid);
      if (previousKey !== null && generated <= previousKey) {
        throw new Error("Generated order key must sort after previous order key");
      }
      if (nextKey !== null && generated >= nextKey) {
        throw new Error("Generated order key must sort before next order key");
      }
      return generated;
    }
    acc += rankToChar(low);
  }
}

export function createOrderKeyAfter(args: { previousKey: string }): string {
  return createOrderKeyBetween({
    previousKey: args.previousKey,
    nextKey: null,
  });
}
