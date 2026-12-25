export function isFsErrorWithCode(
  thrown: unknown,
  expectedCode: string,
): thrown is NodeJS.ErrnoException {
  if (!(thrown instanceof Error)) {
    return false;
  }
  return (thrown as NodeJS.ErrnoException).code === expectedCode;
}
