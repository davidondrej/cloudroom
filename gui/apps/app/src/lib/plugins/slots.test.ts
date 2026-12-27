import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { EMPTY_PLUGIN_SLOT_SNAPSHOT } from "./slots";

// The app once took code blocks, thread menu items, and composer commands from
// plugins and did nothing with them, for months.
it("uses everything that plugins can register", () => {
  const src = join(import.meta.dirname, "../..");
  const code = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/u.test(file))
    // These name every kind, or only describe it.
    .filter(
      (file) => !/\.(?:test|stories)\.|slots\.ts|Capabilities/u.test(file),
    )
    .map((file) => readFileSync(join(src, file), "utf8"))
    .join("\n");
  const unused = Object.keys(EMPTY_PLUGIN_SLOT_SNAPSHOT).filter(
    (kind) => !code.includes(kind),
  );
  expect(unused).toEqual([]);
});
