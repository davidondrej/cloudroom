import { describe, expect, it } from "vitest";
import clsxDefault, {
  clsx,
  type ClassArray,
  type ClassDictionary,
  type ClassValue,
} from "@cloudroom/shared-ui/lib/clsx";
import { cx } from "@cloudroom/shared-ui/lib/cva";
import { cn } from "@cloudroom/shared-ui/lib/utils";

describe("@cloudroom/shared-ui/lib/clsx", () => {
  it("matches clsx 2.1.1 export identity and function metadata", () => {
    expect(clsxDefault).toBe(clsx);
    expect(cx).toBe(clsx);
    expect(clsx.name).toBe("clsx");
    expect(clsx.length).toBe(0);
  });

  it("handles strings, numbers, falsy values, bigints, booleans, symbols, and functions", () => {
    expect(clsx()).toBe("");
    expect(clsx("foo", "bar")).toBe("foo bar");
    expect(clsx("a", 0, -0, NaN, "", false, null, undefined, 0n, "b")).toBe(
      "a b",
    );
    expect(clsx(1, -2, 3.5, Infinity, -Infinity)).toBe(
      "1 -2 3.5 Infinity -Infinity",
    );
    // Upstream clsx 2.1.1 ignores true, bigints, symbols, and functions.
    expect(clsx(true, 1n, 42n, "ok")).toBe("ok");
    expect(
      clsx(
        Symbol("ignored") as unknown as ClassValue,
        (() => "ignored") as unknown as ClassValue,
        "kept",
      ),
    ).toBe("kept");
  });

  it("handles nested arrays, sparse arrays, and objects including inherited and empty keys", () => {
    const nested: ClassArray = [
      "a",
      ["b", [false, 0, null, undefined, ["c", 2]]],
    ];
    expect(clsx(nested)).toBe("a b c 2");

    const sparse: ClassArray = [];
    sparse[0] = "first";
    sparse[3] = "fourth";
    expect(clsx(sparse)).toBe("first fourth");

    const dict: ClassDictionary = {
      on: true,
      off: false,
      num: 1,
      zero: 0,
      str: "yes",
      empty: "",
      big: 1n,
      zeroBig: 0n,
      arr: [],
      obj: {},
    };
    expect(clsx(dict)).toBe("on num str big arr obj");

    const inherited = Object.create({ protoOn: true, protoOff: false });
    inherited.ownOn = true;
    expect(clsx(inherited)).toBe("ownOn protoOn");

    const nullProto = Object.create(null) as ClassDictionary;
    nullProto.alpha = true;
    nullProto.beta = false;
    expect(clsx(nullProto)).toBe("alpha");

    // Matches upstream for..in separator semantics for empty-string keys.
    expect(clsx({ "": true, a: true })).toBe("a");
    expect(clsx({ a: true, "": true })).toBe("a ");
  });

  it("integrates with shared-ui cn()", () => {
    expect(
      cn("px-2 py-1", { "px-4": true, hidden: false }, [null, "text-xs"]),
    ).toBe("py-1 px-4 text-xs");
  });
});
