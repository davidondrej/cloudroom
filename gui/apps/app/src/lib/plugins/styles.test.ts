// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { applyPluginCss, retainPluginCss } from "./styles";

const link = () => document.head.querySelector("link");

it("loads a failed stylesheet again, also when its old preload answers late", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  applyPluginCss("demo", "/demo.css");
  const preload = link();
  retainPluginCss("demo");
  link()?.dispatchEvent(new Event("error"));
  preload?.dispatchEvent(new Event("load"));
  expect(link()).toBeNull();
  applyPluginCss("demo", "/demo.css");
  expect(link()?.rel).toBe("stylesheet");
});
