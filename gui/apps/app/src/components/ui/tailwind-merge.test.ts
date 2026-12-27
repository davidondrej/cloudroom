import { describe, expect, it } from "vitest";
import {
  createTailwindMerge,
  extendTailwindMerge,
  fromTheme,
  getDefaultConfig,
  mergeConfigs,
  twJoin,
  twMerge,
  validators,
} from "@cloudroom/shared-ui/lib/tailwind-merge";
import { cn } from "@cloudroom/shared-ui/lib/utils";

describe("tailwind-merge local port", () => {
  it("resolves conflicting utilities, directional shorthands, and cn()", () => {
    expect(
      twMerge("px-2 py-1 bg-red hover:bg-dark-red", "p-3 bg-[#B91C1C]"),
    ).toBe("hover:bg-dark-red p-3 bg-[#B91C1C]");
    expect(twMerge("p-4 px-2 pl-1")).toBe("p-4 px-2 pl-1");
    expect(twMerge("pl-1 px-2 p-4")).toBe("p-4");
    expect(twMerge("-inset-1 inset-2")).toBe("inset-2");
    expect(twMerge("w-1/2 h-4 size-8")).toBe("size-8");
    expect(
      cn("text-sm font-medium", false && "hidden", [
        "text-lg",
        null,
        undefined,
      ]),
    ).toBe("font-medium text-lg");
  });

  it("handles modifiers, order-sensitive barriers, arbitrary variants, and !important", () => {
    expect(twMerge("hover:focus:bg-red-500 focus:hover:bg-blue-500")).toBe(
      "focus:hover:bg-blue-500",
    );
    expect(twMerge("before:hover:p-2 hover:before:p-4")).toBe(
      "before:hover:p-2 hover:before:p-4",
    );
    expect(twMerge("*:hover:p-2 hover:*:p-4")).toBe("*:hover:p-2 hover:*:p-4");
    expect(twMerge("[&>svg]:hover:p-2 hover:[&>svg]:p-4")).toBe(
      "[&>svg]:hover:p-2 hover:[&>svg]:p-4",
    );
    expect(twMerge("!p-2 p-4! hover:!m-1 hover:m-2!")).toBe("p-4! hover:m-2!");
    expect(twMerge("p-2 !p-4")).toBe("p-2 !p-4");
  });

  it("handles postfix modifiers, arbitrary values, CSS variables, and arbitrary properties", () => {
    expect(twMerge("leading-6 text-sm/8")).toBe("text-sm/8");
    expect(twMerge("text-sm/8 leading-6")).toBe("text-sm/8 leading-6");
    expect(twMerge("text-[14px] text-[hsl(0_0%_0%)]")).toBe(
      "text-[14px] text-[hsl(0_0%_0%)]",
    );
    expect(twMerge("text-sm text-[length:var(--sz)] text-(length:--sz2)")).toBe(
      "text-(length:--sz2)",
    );
    expect(twMerge("font-sans font-[Inter]")).toBe("font-[Inter]");
    expect(twMerge("font-bold font-(family-name:--brand)")).toBe(
      "font-(family-name:--brand)",
    );
    expect(twMerge("[mask-type:luminance] [mask-type:alpha]")).toBe(
      "[mask-type:alpha]",
    );
    expect(twMerge("[--foo:1] [--foo:2] [broken] [:empty]")).toBe(
      "[--foo:2] [broken] [:empty]",
    );
  });

  it("supports twJoin, extendTailwindMerge, createTailwindMerge, mergeConfigs, prefix, and LRU cache", () => {
    expect(
      twJoin("a", false, 0, 0n, null, undefined, ["b", ["c", false, "d"]]),
    ).toBe("a b c d");

    const prefixed = extendTailwindMerge({ prefix: "tw" });
    expect(prefixed("p-2 p-4 tw:p-2 tw:p-4")).toBe("p-2 p-4 tw:p-4");

    const extended = extendTailwindMerge<"custom-size">({
      cacheSize: 2,
      extend: {
        theme: { color: ["brand"] },
        classGroups: {
          "custom-size": [{ box: ["sm", "lg", validators.isNumber] }],
        },
        conflictingClassGroups: { "custom-size": ["p"] },
      },
    });
    expect(extended("bg-red-500 bg-brand")).toBe("bg-brand");
    expect(extended("p-4 box-sm box-2")).toBe("box-2");
    expect(extended("m-1 m-2")).toBe("m-2");
    expect(extended("w-1 w-2")).toBe("w-2");
    expect(extended("bg-red-500 bg-brand")).toBe("bg-brand");

    const custom = createTailwindMerge(
      () => ({
        cacheSize: 0,
        theme: { sz: ["s", "m"] },
        classGroups: { box: [{ box: [fromTheme<"sz">("sz")] }] },
        conflictingClassGroups: {},
        conflictingClassGroupModifiers: {},
        orderSensitiveModifiers: [],
      }),
      (cfg) =>
        mergeConfigs(cfg, {
          extend: { theme: { sz: ["l"] } },
        }),
    );
    expect(custom("box-s box-l")).toBe("box-l");

    const withExperimental = extendTailwindMerge({
      experimentalParseClassName({ className, parseClassName }) {
        if (className.startsWith("keep-")) {
          return {
            isExternal: true,
            modifiers: [],
            hasImportantModifier: false,
            baseClassName: className,
            maybePostfixModifierPosition: undefined,
          };
        }
        return parseClassName(className);
      },
    });
    expect(withExperimental("keep-p-2 p-2 p-4")).toBe("keep-p-2 p-4");
  });

  it("keeps validators module shape and getDefaultConfig array freshness", () => {
    expect(Object.getPrototypeOf(validators)).toBeNull();
    expect(Object.prototype.toString.call(validators)).toBe("[object Module]");
    expect(validators.isArbitraryLength("[12px]")).toBe(true);
    expect(validators.isArbitraryLength("[hsl(0 0% 0%)]")).toBe(false);
    expect(validators.isArbitraryVariableShadow("(--shadow)")).toBe(true);

    const c1 = getDefaultConfig();
    const c2 = getDefaultConfig();
    (c1.classGroups.p[0].p as unknown as unknown[]).push("sentinel");
    expect(c2.classGroups.p[0].p as readonly unknown[]).not.toContain(
      "sentinel",
    );
    expect(c1.classGroups.px[0].px as readonly unknown[]).not.toContain(
      "sentinel",
    );
  });
});
