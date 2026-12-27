import { expect, it } from "vitest";
import { isRoutePath, resolveMovedPage } from "./routes";

const LOOPS = "/plugins/automations/automations";

it.each([
  ["/settings/usage", "/settings/analytics?tab=credits"],
  ["/archived?page=2", "/settings/archived"],
  ["/projects/p1/archived", "/settings/archived"],
  [
    "/projects/my%20app/settings?a=1#git",
    "/settings/projects/my%20app?a=1#git",
  ],
  ["/automations", LOOPS],
  ["/automations?view=browse", `${LOOPS}/browse`],
  ["/automations/p1/a1", `${LOOPS}/p1/a1`],
  ["/tools/automations?view=mine", LOOPS],
  ["/tools/automations?view=browse", `${LOOPS}/browse`],
  ["/tools/automations/browse", `${LOOPS}/browse`],
  ["/tools/automations/p1/a%2F1", `${LOOPS}/p1/a%2F1`],
  ["/tools/automations/p1/a1/edit", `${LOOPS}/p1/a1/edit`],
  ["/extensions?view=installed#top", "/plugins?view=installed#top"],
  ["/extensions/plugins", "/plugins"],
  ["/extensions/plugins/browse?sort=name", "/plugins?sort=name"],
  ["/extensions/plugins/github?a=1#b", "/plugins/github?a=1#b"],
  ["/extensions/skills", "/skills"],
  ["/extensions/skills/library/s1", "/skills/library/s1"],
  ["/extensions/skills/installed/s1#use", "/skills/library/s1#use"],
  ["/extensions/skills/registry", "/skills/registry"],
  ["/extensions/skills/registry/me%2Fnotes", "/skills/registry/me%2Fnotes"],
  ["/tools", "/plugins"],
  ["/tools/plugins", "/plugins"],
  ["/tools/plugins/browse/", "/plugins"],
  ["/tools/plugins/github?a=1", "/plugins/github?a=1"],
  ["/tools/plugins/github/issues/7", "/plugins/github/issues/7"],
  ["/tools/skills", "/skills"],
  ["/tools/skills/installed/s1?a=1", "/skills/library/s1?a=1"],
  ["/tools/skills/registry/me%2Fnotes", "/skills/registry/me%2Fnotes"],
  ["/tools/other", "/extensions/other"],
])("leads the old address %s to %s", (old, today) => {
  expect(resolveMovedPage(new URL(old, "https://app.test"))).toBe(today);
  expect(isRoutePath({ path: old })).toBe(true);
});
