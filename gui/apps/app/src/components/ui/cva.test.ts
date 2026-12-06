import { describe, expect, it } from "vitest";
import { clsx } from "@cloudroom/shared-ui/lib/clsx";
import { cva, cx, type VariantProps } from "@cloudroom/shared-ui/lib/cva";

describe("@cloudroom/shared-ui/lib/cva", () => {
  it("exports cx as clsx", () => {
    expect(cx).toBe(clsx);
    expect(cx("a", ["b", { c: true, d: false }], null, undefined)).toBe(
      "a b c",
    );
  });

  it("handles base-only definitions and class/className merging", () => {
    const plain = cva("base");
    expect(plain()).toBe("base");
    expect(plain({ class: "c1" })).toBe("base c1");
    expect(plain({ className: "c2" })).toBe("base c2");
    expect(cva()()).toBe("");
    expect(cva(["a", { b: true, c: false }])({ className: "d" })).toBe("a b d");
  });

  it("resolves variants, defaults, explicit null suppression, and boolean/zero keys", () => {
    const button = cva("btn", {
      variants: {
        intent: { primary: "bg-blue", secondary: "bg-gray" },
        disabled: { true: "opacity-50", false: "cursor-pointer" },
        level: { 0: "lvl-0", 1: "lvl-1" },
      },
      defaultVariants: {
        intent: "primary",
        disabled: false,
        level: 0,
      },
    });

    type ButtonVariantProps = VariantProps<typeof button>;
    const valid: ButtonVariantProps = {
      intent: "secondary",
      disabled: true,
      level: 1,
    };
    expect(button(valid)).toBe("btn bg-gray opacity-50 lvl-1");

    expect(button()).toBe("btn bg-blue cursor-pointer lvl-0");
    expect(button({ intent: undefined, disabled: undefined })).toBe(
      "btn bg-blue cursor-pointer lvl-0",
    );
    expect(button({ intent: null, disabled: null, level: null })).toBe("btn");
    expect(button({ level: 0, disabled: false })).toBe(
      "btn bg-blue cursor-pointer lvl-0",
    );
  });

  it("evaluates compoundVariants with defaults, arrays, undefined, and null", () => {
    const badge = cva("badge", {
      variants: {
        intent: { primary: "p", secondary: "s", danger: "d" },
        size: { sm: "text-xs", lg: "text-lg" },
        outlined: { true: "border", false: "border-0" },
      },
      defaultVariants: {
        intent: "primary",
        size: "sm",
        outlined: false,
      },
      compoundVariants: [
        { intent: "primary", size: "sm", class: "cv-ps" },
        {
          intent: ["primary", "secondary"],
          outlined: true,
          className: "cv-out",
        },
        { intent: null, class: "cv-null" },
      ],
    });

    expect(badge()).toBe("badge p text-xs border-0 cv-ps");
    expect(badge({ intent: undefined })).toBe("badge p text-xs border-0 cv-ps");
    expect(badge({ intent: "secondary", outlined: true })).toBe(
      "badge s text-xs border cv-out",
    );
    expect(badge({ intent: null, className: "extra" })).toBe(
      "badge text-xs border-0 cv-null extra",
    );
  });

  it("matches upstream defaultVariants getter evaluation with and without compoundVariants", () => {
    let noCompoundReads = 0;
    const singleReadDefaults = {
      get tone() {
        noCompoundReads += 1;
        if (noCompoundReads > 1) {
          throw new Error("getter read more than once without compoundVariants");
        }
        return "ok" as const;
      },
    };
    const noCompound = cva("base", {
      variants: { tone: { ok: "text-green", bad: "text-red" } },
      defaultVariants: singleReadDefaults,
    });
    expect(noCompound()).toBe("base text-green");
    expect(noCompoundReads).toBe(1);

    let step = 0;
    const dynamicDefaults = {
      get tone() {
        step += 1;
        return step === 1 ? ("ok" as const) : ("bad" as const);
      },
    };
    const withCompound = cva("base", {
      variants: { tone: { ok: "text-green", bad: "text-red" } },
      defaultVariants: dynamicDefaults,
      compoundVariants: [{ tone: "bad", class: "cv-bad" }],
    });
    expect(withCompound()).toBe("base text-green cv-bad");
    expect(step).toBe(2);
  });
});
