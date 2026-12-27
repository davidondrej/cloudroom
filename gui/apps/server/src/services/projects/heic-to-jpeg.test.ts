import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { heicToJpeg } from "./heic-to-jpeg.js";

const heic = (bytes: Uint8Array<ArrayBuffer>) =>
  new File([bytes], "IMG_0001.heic", { type: "image/heic" });

const notSupported = {
  status: 400,
  body: expect.objectContaining({
    message: expect.stringContaining("HEIC images are not supported"),
  }),
};

describe("heicToJpeg", () => {
  it("converts the upload's bytes in memory", async () => {
    const upload = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
    const seen: Uint8Array[] = [];
    const jpeg = await heicToJpeg(heic(upload), async (bytes) => {
      seen.push(bytes);
      return new Uint8Array([0xff, 0xd8, 0xff]);
    });

    expect(seen).toEqual([upload]);
    expect(jpeg.name).toBe("IMG_0001.jpg");
    expect(jpeg.type).toBe("image/jpeg");
    expect(new Uint8Array(await jpeg.arrayBuffer())).toEqual(
      new Uint8Array([0xff, 0xd8, 0xff]),
    );
  });

  it("rejects a conversion that fails or returns nothing", async () => {
    const upload = heic(new Uint8Array([1, 2, 3]));
    await expect(
      heicToJpeg(upload, () => Promise.reject(new Error("exit 1"))),
    ).rejects.toMatchObject(notSupported);
    await expect(
      heicToJpeg(upload, async () => new Uint8Array()),
    ).rejects.toMatchObject(notSupported);
  });

  // Only macOS has ImageIO. The converter runs with file writes denied, so this also shows it stages no file.
  it.runIf(process.platform === "darwin")(
    "converts a real HEIC on macOS",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "bb-heic-"));
      try {
        await promisify(execFile)("/usr/bin/sips", [
          "-s",
          "format",
          "heic",
          "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericDocumentIcon.icns",
          "--out",
          join(dir, "in.heic"),
        ]);
        const jpeg = await heicToJpeg(
          heic(await readFile(join(dir, "in.heic"))),
        );
        const bytes = new Uint8Array(await jpeg.arrayBuffer());
        expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      } finally {
        await rm(dir, { force: true, recursive: true });
      }
    },
  );
});
