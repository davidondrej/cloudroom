// @vitest-environment jsdom

import { createElement, useState } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  installForeignDomMutationGuard,
  runWithPluginDomIsolationAsync,
} from "./dom-guard";

installForeignDomMutationGuard();
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function Row() {
  const [visible, setVisible] = useState(true);
  return createElement(
    "div",
    { onClick: () => setVisible(false) },
    visible && createElement("b", null, "row"),
  );
}

it("survives React removing a node that a browser extension moved", () => {
  const { container } = render(createElement(Row));
  const wrapper = document.createElement("font");
  screen.getByText("row").replaceWith(wrapper);
  wrapper.append("translated");

  act(() => wrapper.click());
  expect(container.querySelector("b")).toBeNull();
  expect(console.warn).toHaveBeenCalledWith(
    expect.stringContaining("removeChild: <b> is no longer a child of <div>"),
    expect.anything(),
  );
});

it("keeps React's nodes in place while a plugin runs, also in its callbacks", async () => {
  const { container } = render(createElement(Row));
  const row = screen.getByText("row");
  const own = document.createElement("i");
  await runWithPluginDomIsolationAsync(() => {
    document.body.append(row, own);
    own.addEventListener("click", () => own.append(row, "mine"));
  }, "mover");
  own.click();

  expect(container.contains(row)).toBe(true);
  expect(own.parentNode).toBe(document.body);
  expect(own.textContent).toBe("mine");
  expect(console.warn).toHaveBeenCalledWith(
    expect.stringContaining('plugin "mover" tried to move <b>'),
    expect.anything(),
  );

  // The app's own code may still move it, and its observers keep their `this`.
  let observedBy: unknown;
  const observer = new MutationObserver(function (this: unknown) {
    observedBy = this;
  });
  observer.observe(own, { childList: true });
  own.append(row);
  expect(own.contains(row)).toBe(true);
  await Promise.resolve();
  expect(observedBy).toBe(observer);
});
