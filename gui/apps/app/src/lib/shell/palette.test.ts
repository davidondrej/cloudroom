// @vitest-environment jsdom
import { expect, it } from "vitest";
import { rankPaletteActions, readPaletteRecents, recordPaletteRecent } from "./palette";

const actions = ["New thread", "Rename thread", "Open terminal"].map((title) => ({
  group: title.endsWith("thread") ? "Threads" : "Workspace",
  id: title,
  run: () => {},
  shortcut: null,
  title,
}));
const rank = (query: string, recentIds: string[] = []) => rankPaletteActions({ actions, query, recentIds });
const titles = (...args: Parameters<typeof rank>) => rank(...args).map(({ action }) => action.title);

it("shows everything without a query, the last used actions first", () => {
  expect(titles("  ", ["Open terminal", "uninstalled"])).toEqual(["Open terminal", "New thread", "Rename thread"]);
});

it("puts a better match before a recent action, searches group names too, and marks the letters", () => {
  expect(titles("re", ["New thread"])[0]).toBe("Rename thread");
  expect(titles("workspace")).toEqual(["Open terminal"]);
  expect(titles("zzz")).toEqual([]);
  const [best] = rank("term");
  expect(best?.positions.map((at) => best.action.title[at]).join("")).toBe("term");
});

it("remembers the last eight actions once each, also when the saved list is broken", () => {
  localStorage.setItem("room.palette.recents", "{");
  expect(readPaletteRecents()).toEqual([]);
  for (const id of "abcdefghia") recordPaletteRecent(readPaletteRecents(), id);
  expect(readPaletteRecents().join("")).toBe("aihgfedc");
});
