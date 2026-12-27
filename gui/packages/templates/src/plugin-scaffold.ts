import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  PLUGIN_SDK_NPM_VERSION,
  PLUGIN_SDK_PACKAGE_NAME,
  PLUGIN_SDK_VERSION,
} from "@cloudroom/domain";
import {
  PLUGIN_SHIMMED_TYPE_DEPENDENCIES,
  PLUGIN_STARTER_DEPENDENCIES,
  PLUGIN_STARTER_FILES,
} from "./generated/plugin-starter-files.generated.js";
import {
  bbEnginesFloor,
  displayNameOf,
  renderComponentsJson,
  renderStarterApp,
  renderStarterOverview,
  renderStarterReadme,
  renderStarterServer,
  renderStarterSkill,
  renderTsconfig,
} from "./plugin-starter-templates.js";

export {
  migratePluginToPackageLayout,
  resolvePluginSdkLayout,
  setPluginSdkPin,
  syncPluginTypes,
  type PluginPackageLayoutMigration,
  type ShimmedTypePinChange,
} from "./plugin-layout.js";

export async function scaffoldPlugin(args: {
  targetDir: string;
  packageName: string;
  roomVersion: string;
}): Promise<void> {
  const { targetDir, packageName, roomVersion } = args;
  try {
    await mkdir(targetDir, { recursive: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`directory already exists: ${targetDir}`);
    }
    throw err;
  }

  const manifest = {
    name: packageName,
    version: "0.1.0",
    type: "module",
    engines: {
      room: bbEnginesFloor(roomVersion),
      roomPluginSdk: `>=${PLUGIN_SDK_VERSION}`,
    },
    room: {
      name: displayNameOf(packageName),
      description: "A Cloudroom plugin with an example todo list.",
      branding: { icon: "ListTodo" },
      server: "./server.ts",
      app: "./app.tsx",
    },
    dependencies: {
      ...PLUGIN_STARTER_DEPENDENCIES,
      zod: "^4.3.6",
    },
    devDependencies: {
      [PLUGIN_SDK_PACKAGE_NAME]: PLUGIN_SDK_NPM_VERSION,
      "@types/better-sqlite3": "^7.6.12",
      "@types/node": "^22.0.0",
      "@types/react": "^19.0.0",
      "@types/react-dom": "^19.0.0",
      "better-sqlite3": "^12.0.0",
      "cron-parser": "^5.5.0",
      hono: "^4.11.9",
      typescript: "^5.7.0",
      ...PLUGIN_SHIMMED_TYPE_DEPENDENCIES,
    },
  };

  await Promise.all([
    writeFile(
      join(targetDir, "package.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    ),
    writeFile(join(targetDir, "server.ts"), renderStarterServer(packageName)),
    writeFile(join(targetDir, "app.tsx"), renderStarterApp(packageName)),
    writeFile(join(targetDir, "tsconfig.json"), renderTsconfig()),
    writeFile(
      join(targetDir, "components.json"),
      renderComponentsJson(roomVersion),
    ),
    writeFile(join(targetDir, ".gitignore"), "dist/\nnode_modules/\n"),
    writeFile(join(targetDir, "README.md"), renderStarterReadme(packageName)),
    writeFile(
      join(targetDir, "PLUGIN_OVERVIEW.md"),
      renderStarterOverview(packageName),
    ),
  ]);

  for (const starter of PLUGIN_STARTER_FILES) {
    const dest = join(targetDir, starter.target);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, starter.content);
  }

  const skillDir = join(targetDir, "skills", "example-todos");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), renderStarterSkill(packageName));
}
