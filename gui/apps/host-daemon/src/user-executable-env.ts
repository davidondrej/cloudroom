export function userExecutableProcessOptions(environment: NodeJS.ProcessEnv): {
  shellPath?: string;
} {
  const resolvedPath = environment.PATH;
  if (resolvedPath === undefined) {
    return {};
  }
  return { shellPath: resolvedPath };
}
