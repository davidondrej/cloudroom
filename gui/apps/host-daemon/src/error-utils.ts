export interface SummarizedError {
  readonly errorName: string;
  readonly errorMessage: string;
}

export function normalizeCaughtError(thrown: unknown): Error {
  if (thrown instanceof Error) {
    return thrown;
  }
  return new Error(String(thrown));
}

export function summarizeError(thrown: unknown): SummarizedError {
  if (thrown instanceof Error) {
    return {
      errorName: thrown.name,
      errorMessage: thrown.message,
    };
  }
  return {
    errorName: "NonError",
    errorMessage: String(thrown),
  };
}

export function runtimeErrorLogFields(
  thrown: unknown,
): { err: unknown } | SummarizedError {
  if (process.env.NODE_ENV === "production") {
    return summarizeError(thrown);
  }
  return { err: thrown };
}
