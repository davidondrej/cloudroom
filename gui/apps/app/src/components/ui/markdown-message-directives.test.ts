import { afterEach, describe, expect, it, vi } from "vitest";
import type { Paragraph, Root } from "mdast";
import type { PluginMessageDirectiveProps } from "@cloudroom/plugin-sdk";
import {
  buildMessageDirectiveRegistry,
  MESSAGE_DIRECTIVE_MOUNT_LIMIT,
  normalizeDirectiveAttributes,
  reconstructDirectiveSource,
  remarkMessageDirectives,
  type MountedMessageDirective,
} from "./markdown-message-directives";
import type { PluginMessageDirectiveSlot } from "@/lib/plugins/slots";

function DirectiveStub(_props: PluginMessageDirectiveProps) {
  return null;
}

function slot(
  overrides: Partial<PluginMessageDirectiveSlot> &
    Pick<PluginMessageDirectiveSlot, "id" | "pluginId">,
): PluginMessageDirectiveSlot {
  return {
    component: DirectiveStub,
    generation: 1,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildMessageDirectiveRegistry", () => {
  it("maps a unique directive id to its slot", () => {
    const registry = buildMessageDirectiveRegistry([
      slot({ id: "inline-vis", pluginId: "demo" }),
    ]);
    expect(registry.get("inline-vis")).toEqual({
      status: "ok",
      slot: expect.objectContaining({
        id: "inline-vis",
        pluginId: "demo",
      }),
    });
  });

  it("records cross-plugin collisions with no winner and warns once", () => {
    const warn = vi.fn();
    const registry = buildMessageDirectiveRegistry(
      [
        slot({ id: "inline-vis", pluginId: "zeta" }),
        slot({ id: "inline-vis", pluginId: "alpha" }),
        slot({ id: "chart", pluginId: "alpha" }),
      ],
      { warn },
    );

    expect(registry.get("inline-vis")).toEqual({
      status: "collision",
      pluginIds: ["alpha", "zeta"],
    });
    expect(registry.get("chart")?.status).toBe("ok");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('message directive "inline-vis"');
    expect(warn.mock.calls[0]?.[0]).toContain("alpha");
    expect(warn.mock.calls[0]?.[0]).toContain("zeta");
  });
});

describe("normalizeDirectiveAttributes / reconstructDirectiveSource", () => {
  it("keeps only string attribute values", () => {
    expect(
      normalizeDirectiveAttributes({
        file: "demo.html",
        empty: "",
        dropped: null,
        alsoDropped: undefined,
      }),
    ).toEqual({ file: "demo.html", empty: "" });
  });

  it("reconstructs leaf directive source with JSON-quoted attributes", () => {
    expect(reconstructDirectiveSource("inline-vis", {})).toBe("::inline-vis");
    expect(
      reconstructDirectiveSource("inline-vis", { file: 'demo"x".html' }),
    ).toBe('::inline-vis{file="demo\\"x\\".html"}');
  });

  it("uses the supplied marker for text directives", () => {
    expect(reconstructDirectiveSource("30", {}, ":")).toBe(":30");
    expect(reconstructDirectiveSource("x", { a: "1" }, ":")).toBe(':x{a="1"}');
  });

  it("keeps __proto__ as an own string attribute without mutating the prototype", () => {
    const raw = JSON.parse(
      '{"__proto__":"polluted","file":"a.html"}',
    ) as Record<string, string>;
    const normalized = normalizeDirectiveAttributes(raw);
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(normalized, "__proto__")?.value,
    ).toBe("polluted");
    expect(normalized.file).toBe("a.html");
  });
});

describe("remarkMessageDirectives", () => {
  it("keeps literal text directives separate from adjacent HAST mention nodes", () => {
    const mentionNode = {
      type: "text" as const,
      value: "",
      data: {
        hName: "room-thread-mention",
        hProperties: { dataThreadId: "thr_child" },
      },
    };
    const paragraph: Paragraph = {
      type: "paragraph",
      children: [
        mentionNode,
        {
          type: "textDirective",
          name: "30",
          attributes: {},
          children: [],
        } as unknown as Paragraph["children"][number],
        { type: "text", value: " pm" },
      ],
    };
    const tree: Root = { type: "root", children: [paragraph] };
    const mounts: MountedMessageDirective[] = [];

    remarkMessageDirectives({
      indexBase: 0,
      limit: MESSAGE_DIRECTIVE_MOUNT_LIMIT,
      mounts,
      registry: new Map(),
    })(tree, { value: "" });

    expect(mentionNode.value).toBe("");
    expect(paragraph.children).toEqual([
      mentionNode,
      { type: "text", value: ":30 pm" },
    ]);
  });
});
