import { makeThreadListEntry } from "@cloudroom/test-helpers/domain-fixtures";
import { expect, it } from "vitest";
import {
  buildProjectThreadGroups,
  buildSectionThreadList,
  type ProjectThreadItem,
  type ThreadComparator,
} from "../../src/sidebar/tree.js";

const HOUR = 3_600_000;
type Overrides = Parameters<typeof makeThreadListEntry>[0];
const thread = (id: string, more: Overrides = {}) =>
  makeThreadListEntry({ id, status: "idle", latestAttentionAt: 0, ...more });

/** `parent(child child)`, sections as `Name[...]`. */
const outline = (items: readonly ProjectThreadItem[]): string =>
  items
    .map((item) => {
      if (item.kind === "section") {
        return `${item.group.name}[${outline(item.group.items)}]`;
      }
      const { children, thread: own } = item.node;
      return children.length ? `${own.id}(${outline(children)})` : own.id;
    })
    .join(" ");

it("shows every thread once when parents form a cycle", () => {
  const tree = buildProjectThreadGroups([
    thread("a", { parentThreadId: "b" }),
    thread("b", { parentThreadId: "a" }),
    thread("self", { parentThreadId: "self" }),
    thread("orphan", { parentThreadId: "gone" }),
  ]);
  expect(outline(tree)).toBe("a(b) orphan self");
});

it("puts working threads first but leaves imported chats in their place", () => {
  const old = { status: "starting", latestAttentionAt: HOUR } as const;
  const tree = buildProjectThreadGroups([
    thread("recent", { latestAttentionAt: 5 * HOUR }),
    thread("imported", { ...old, updatedAt: 3 * HOUR }),
    thread("started", { ...old, updatedAt: HOUR }),
  ]);
  expect(outline(tree)).toBe("started recent imported");
});

it("hands back the same nodes, except on the path that changed", () => {
  const child = thread("child", { parentThreadId: "parent" });
  const parents = [thread("quiet"), thread("parent")];
  const before = buildProjectThreadGroups([...parents, child]);
  const again = buildProjectThreadGroups([...parents, child]);
  const waiting = { ...child, hasPendingInteraction: true };
  const after = buildProjectThreadGroups([...parents, waiting]);
  expect(outline(before)).toBe("parent(child) quiet");
  const reused = (items: ProjectThreadItem[]) =>
    items.map((item) => before.includes(item));
  expect(reused(again)).toEqual([true, true]);
  expect(reused(after)).toEqual([false, true]);
  expect(after[0]).toMatchObject({
    node: { stats: { childCount: 1, childActivity: { pending: true } } },
  });
});

it("sorts sections and their threads by item, but children by thread", () => {
  const name = (item: ProjectThreadItem) =>
    item.kind === "section" ? item.group.name : item.node.thread.id;
  const zToA: ThreadComparator = Object.assign(() => 0, {
    compareItems: (left: ProjectThreadItem, right: ProjectThreadItem) =>
      name(right).localeCompare(name(left)),
  });
  const list = buildSectionThreadList(
    [
      thread("x", { sectionId: "1" }),
      thread("y", { sectionId: "1" }),
      thread("loose"),
      thread("kid-a", { parentThreadId: "loose" }),
      thread("kid-b", { parentThreadId: "loose" }),
    ],
    zToA,
    [
      { id: "1", name: "Apples" },
      { id: "2", name: "Zebras" },
    ],
  );
  expect(outline(list)).toBe("Zebras[] Apples[y x] loose(kid-a kid-b)");
});
