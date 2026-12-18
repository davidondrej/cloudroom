import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePackagedAppBinary } from "../scripts/packaged-app-paths.mjs";
import { nativeLinuxArchFlag } from "../scripts/run-electron-builder.mjs";

describe("native Linux desktop packaging", () => {
  it.each([
    ["arm64", "linux-arm64-unpacked"],
    ["x64", "linux-unpacked"],
  ])("packages and launches the same %s build", async (arch, folder) => {
    expect(nativeLinuxArchFlag(arch)).toBe(`--${arch}`);
    const binary = await resolvePackagedAppBinary({
      arch,
      executableName: "cloudroom",
      platform: "linux",
      productName: "Cloudroom",
      releaseDir: "release",
    });
    expect(binary).toBe(join("release", folder, "cloudroom"));
  });

  it("rejects unsupported host architectures", () => {
    expect(() => nativeLinuxArchFlag("ia32")).toThrow(/Unsupported Linux/);
  });
});
