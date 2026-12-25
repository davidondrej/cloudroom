import { join } from "node:path";
import { experimental_defineProviderBridge } from "@cloudroom/plugin-sdk/provider-bridge";
import { piProviderBridgeDefinition } from "room-plugin-provider-pi/src/bridge/bridge.js";
import { createCloudroomHostStore, grantOf, isModelList } from "./catalog.js";

// Cloudroom runs Pi in its own isolated home directory (docs/scopes/cloudroom-agent.md): it never reads or changes
// the user's Pi logins, models, or settings, and offers only Cloudroom's curated models. Sign-in grants update
// auth.json and baseUrl; live model refreshes pull /api/inference/v1/models on model/list.

let home: string | null = null;
const store = createCloudroomHostStore();

export const experimental_providerBridge = experimental_defineProviderBridge({
  ...piProviderBridgeDefinition,
  start: (context) => {
    const dir = (home = join(context.dataDir, "pi-home"));
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_SKIP_VERSION_CHECK = "1";
    process.env.ROOM_PI_DISABLE_LOCAL_MODELS = "1";
    store.init(dir);
    piProviderBridgeDefinition.start?.(context);
  },
  handleLine: (line) => {
    const grant = grantOf(line);
    if (grant && home !== null) {
      try {
        store.applyGrant(home, grant);
      } catch (error) {
        process.stderr.write(`Cloudroom couldn't save its settings: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    } else if (isModelList(line) && home !== null) {
      void store.refreshCatalog(home).finally(() => piProviderBridgeDefinition.handleLine(line));
      return;
    }
    piProviderBridgeDefinition.handleLine(line);
  },
});
