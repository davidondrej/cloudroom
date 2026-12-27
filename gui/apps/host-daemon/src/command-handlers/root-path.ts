import fs from "node:fs/promises";
import { CommandDispatchError } from "../command-dispatch-support.js";

export async function resolveNonSymlinkDirectoryPath(args: {
  description: string;
  path: string;
}): Promise<string> {
  const info = await fs.lstat(args.path);
  if (info.isSymbolicLink()) {
    throw new CommandDispatchError(
      "invalid_path",
      `${args.description} "${args.path}" must not be a symlink`,
    );
  }
  if (!info.isDirectory()) {
    throw new CommandDispatchError(
      "invalid_path",
      `${args.description} "${args.path}" is not a directory`,
    );
  }
  return fs.realpath(args.path);
}
