// @vitest-environment jsdom

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OverflowFade, type OverflowFadeTone } from "./overflow-fade";

afterEach(cleanup);

const TONE_TOKEN: Record<OverflowFadeTone, string> = {
  background: "background",
  sidebar: "sidebar",
  "surface-raised": "surface-raised-solid",
};

const SIZE_TOKEN = {
  default: "6",
  sm: "2",
  lg: "24",
} as const;

describe("OverflowFade", () => {
  it("renders exact layout, gradient, and data attributes across all placements, tones, sizes, and inset modes", () => {
    const placements = ["above", "below", "left", "right"] as const;
    const tones: readonly OverflowFadeTone[] = [
      "background",
      "sidebar",
      "surface-raised",
    ];
    const sizes = ["default", "sm", "lg"] as const;

    for (const placement of placements) {
      for (const tone of tones) {
        for (const size of sizes) {
          for (const inset of [false, true]) {
            const { container, unmount } = render(
              <OverflowFade
                placement={placement}
                tone={tone}
                size={size}
                inset={inset}
                className="z-10"
              />,
            );
            const el = container.firstElementChild as HTMLElement;
            const classes = new Set(el.className.split(/\s+/));

            expect(el.getAttribute("aria-hidden")).toBe("true");
            expect(el.getAttribute("data-overflow-fade")).toBe(placement);
            expect(el.getAttribute("data-overflow-fade-tone")).toBe(tone);
            expect(el.getAttribute("data-overflow-fade-inset")).toBe(
              inset ? "" : null,
            );
            expect(classes.has("pointer-events-none")).toBe(true);
            expect(classes.has("absolute")).toBe(true);
            expect(classes.has("z-10")).toBe(true);

            const n = SIZE_TOKEN[size];
            const color = TONE_TOKEN[tone];

            if (placement === "left" || placement === "right") {
              expect(classes.has("inset-y-0")).toBe(true);
              expect(classes.has(`${placement}-0`)).toBe(true);
              expect(classes.has(`w-${n}`)).toBe(true);
              expect(
                classes.has(
                  placement === "left"
                    ? "bg-gradient-to-l"
                    : "bg-gradient-to-r",
                ),
              ).toBe(true);
              expect(classes.has("from-transparent")).toBe(true);
              expect(classes.has(`to-${color}`)).toBe(true);
            } else {
              expect(classes.has("inset-x-0")).toBe(true);
              expect(classes.has(`h-${n}`)).toBe(true);
              expect(classes.has("bg-gradient-to-b")).toBe(true);
              const edge = placement === "above" ? "top" : "bottom";
              expect(classes.has(inset ? `${edge}-0` : `-${edge}-${n}`)).toBe(
                true,
              );
              const fadeToColor = (placement === "above") !== inset;
              expect(
                classes.has(fadeToColor ? "from-transparent" : `from-${color}`),
              ).toBe(true);
              expect(
                classes.has(fadeToColor ? `to-${color}` : "to-transparent"),
              ).toBe(true);
            }

            unmount();
          }
        }
      }
    }
  });
});
