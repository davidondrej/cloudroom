import { execFile } from "node:child_process";
import { basename, extname } from "node:path";
import { promisify } from "node:util";
import { PROMPT_FILE_ATTACHMENT_LIMIT_BYTES } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";

const HEIC_MIME_TYPES = new Set([
  "image/heic",
  "image/heic-sequence",
  "image/heif",
  "image/heif-sequence",
]);

// macOS's ImageIO, the converter sips uses, in memory: the HEIC comes in on stdin and the JPEG goes out on stdout,
// the same bytes sips writes. Never a file: sips stages its JPEG in the per-user temp folder even with TMPDIR set,
// and sandboxed agents can write that folder (docs/scopes/security.md).
const TO_JPEG = `ObjC.import("Foundation"); ObjC.import("ImageIO");
function run() {
  var source = $.CGImageSourceCreateWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile, null);
  if (!source || $.CGImageSourceGetCount(source) < 1) throw new Error("not an image");
  var jpeg = $.NSMutableData.data;
  var destination = $.CGImageDestinationCreateWithData(jpeg, $("public.jpeg"), 1, null);
  $.CGImageDestinationAddImageFromSource(destination, source, 0, null);
  if (!$.CGImageDestinationFinalize(destination)) throw new Error("not converted");
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(jpeg);
}`;

// No file writes and no network, so a converter that starts staging a file fails instead.
const NO_WRITES =
  '(version 1)(allow default)(deny file-write*)(allow file-write-data (literal "/dev/null") (literal "/dev/dtracehelper"))(deny network*)';

async function imageIoToJpeg(
  heic: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const conversion = promisify(execFile)(
    "/usr/bin/sandbox-exec",
    ["-p", NO_WRITES, "/usr/bin/osascript", "-l", "JavaScript", "-e", TO_JPEG],
    {
      encoding: "buffer",
      maxBuffer: PROMPT_FILE_ATTACHMENT_LIMIT_BYTES,
      timeout: 30_000,
    },
  );
  // A converter that exits early closes stdin. Its exit code says why.
  conversion.child.stdin?.on("error", () => {});
  conversion.child.stdin?.end(heic);
  return (await conversion).stdout;
}

/** Converts a HEIC or HEIF upload to JPEG, which Claude, OpenAI and Chromium can read. Other files pass through. */
export async function heicToJpeg(
  file: File,
  convert: (
    heic: Uint8Array,
  ) => Promise<Uint8Array<ArrayBuffer>> = imageIoToJpeg,
): Promise<File> {
  const mimeType = (file.type.split(";")[0] ?? "").trim().toLowerCase();
  if (!HEIC_MIME_TYPES.has(mimeType)) return file;
  try {
    const jpeg = await convert(new Uint8Array(await file.arrayBuffer()));
    if (jpeg.length === 0) throw new Error("No JPEG");
    const name = `${basename(file.name, extname(file.name))}.jpg`;
    return new File([jpeg], name, { type: "image/jpeg" });
  } catch {
    throw new ApiError(
      400,
      "invalid_request",
      "HEIC images are not supported. Convert the image to JPEG or PNG before attaching it.",
    );
  }
}
