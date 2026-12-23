import { z } from "zod";

export const CLIENT_TURN_REQUEST_ID_SUFFIX_LENGTH = 10;
export const CLIENT_TURN_REQUEST_ID_ALPHABET =
  "23456789abcdefghijkmnpqrstuvwxyz";

const idPattern = `^creq_[${CLIENT_TURN_REQUEST_ID_ALPHABET}]{${CLIENT_TURN_REQUEST_ID_SUFFIX_LENGTH}}$`;
export const clientTurnRequestIdSchema = z
  .string()
  .regex(new RegExp(idPattern, "u"));
export type ClientTurnRequestId = z.infer<typeof clientTurnRequestIdSchema>;

export const formatClientTurnRequestIdSuffix = (args: {
  suffix: string;
}): ClientTurnRequestId =>
  clientTurnRequestIdSchema.parse(`creq_${args.suffix}`);

export function encodeClientTurnRequestIdAlphabetIndexes({
  indexes,
}: {
  indexes: readonly number[];
}): ClientTurnRequestId {
  const length = CLIENT_TURN_REQUEST_ID_SUFFIX_LENGTH;
  if (indexes.length !== length) {
    throw new Error(
      `Client turn request id requires ${length} alphabet indexes`,
    );
  }
  const letters = indexes.map((index) => {
    const letter =
      Number.isInteger(index) && CLIENT_TURN_REQUEST_ID_ALPHABET[index];
    if (letter) return letter;
    throw new Error(`Invalid client turn request id alphabet index ${index}`);
  });
  return formatClientTurnRequestIdSuffix({ suffix: letters.join("") });
}

export function encodeClientTurnRequestIdNumber({
  value,
}: {
  value: number;
}): ClientTurnRequestId {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      "Client turn request id number must be a safe non-negative integer",
    );
  }
  const base = CLIENT_TURN_REQUEST_ID_ALPHABET.length;
  let suffix = "";
  let rest = value;
  while (suffix.length < CLIENT_TURN_REQUEST_ID_SUFFIX_LENGTH) {
    suffix = CLIENT_TURN_REQUEST_ID_ALPHABET[rest % base] + suffix;
    rest = Math.floor(rest / base);
  }
  return formatClientTurnRequestIdSuffix({ suffix });
}
