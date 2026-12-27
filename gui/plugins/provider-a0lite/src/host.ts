import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { experimental_acpProviderBridge as acp } from "@cloudroom/plugin-sdk/provider-bridge/acp";
// @ts-expect-error The build bundles it as text.
import source from "../../../../core/src/runtime/a0lite.py" with { type: "text" };

/** Puts our plugin where A0 Lite loads it from, once A0 Lite is there. */
function addPlugin(): void {
  const home = process.env.A0LITE_HOME || join(homedir(), ".a0lite");
  const folder = join(
    home,
    "config/.a0lite/plugins/cloudroom/bridge/extensions",
  );
  const file = join(folder, "bridge.py");
  if (
    !existsSync(home) ||
    (existsSync(file) && readFileSync(file, "utf8") === source)
  )
    return;
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, source);
}

export const experimental_providerBridge = {
  ...acp,
  handleLine(line: string): void {
    try {
      addPlugin();
    } catch (error) {
      console.error("Could not add Cloudroom's A0 Lite plugin:", error);
    }
    acp.handleLine(line);
  },
};
