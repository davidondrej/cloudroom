import {
  getHostPathDirname,
  isAbsoluteHostPath,
  isHostPathWithin,
  isWindowsHostPath,
  joinHostPath,
  normalizeHostPath,
} from "@cloudroom/domain";

/** One spelling for an absolute path, or null for a relative one. */
export const normalizeAbsoluteFilePath = (args: {
  path: string;
}): string | null => normalizeHostPath(args.path);

/** The root itself counts as within. */
export const isAbsoluteFilePathWithinRoot = (args: {
  candidatePath: string;
  rootPath: string;
}): boolean => isHostPathWithin(args);

export function buildAbsoluteFilePath(args: {
  path: string;
  rootPath: string;
}): string {
  const { path, rootPath } = args;
  if (isAbsoluteHostPath(path)) return path;
  const windowsPath = isWindowsHostPath(rootPath)
    ? joinHostPath({ rootPath, relativePath: path })
    : null;
  return windowsPath ?? `${rootPath.replace(/\/+$/u, "")}/${path}`;
}

export function resolveAbsoluteFilePath(args: {
  path: string;
  rootPath: string | null | undefined;
}): string | null {
  const { path, rootPath } = args;
  if (isAbsoluteHostPath(path)) return path;
  return rootPath ? buildAbsoluteFilePath({ path, rootPath }) : null;
}

export function getAbsoluteDirname({ path }: { path: string }): string {
  const windowsDirname = isWindowsHostPath(path)
    ? getHostPathDirname(path)
    : null;
  const parent = /^(.+)\/[^/]+\/*$/su.exec(path)?.[1];
  return windowsDirname ?? parent ?? "/";
}
