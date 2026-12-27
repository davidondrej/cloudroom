import { FILE_LIST_LIMIT_MAX } from "@cloudroom/server-contract";
import { parseBoundedPositiveOptionalInteger } from "../services/lib/validation.js";

export const parseFileListLimit = (value: string | undefined): number =>
  parseBoundedPositiveOptionalInteger({
    value,
    name: "limit",
    defaultValue: 1_000,
    max: FILE_LIST_LIMIT_MAX,
  });
