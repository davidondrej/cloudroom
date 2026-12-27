export function isFsErrorWithCode(error: Error, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}
