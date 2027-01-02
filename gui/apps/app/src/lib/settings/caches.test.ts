// @vitest-environment jsdom
import { hidePrivate, streamerModePattern } from "@cloudroom/shared-ui/lib/streamer-mode";
import { beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { createLastKnownCache, noteModelNames } from "./caches";

const names = (options: { maxEntries?: number; obsoletePrefixes?: string[] } = {}) =>
  createLastKnownCache({ prefix: "names", version: "2", schema: z.string(), ...options });

beforeEach(() => localStorage.clear());

it("shows public Claude 5.6 names in Streamer mode and still masks newer models", () => {
  const opus = { model: "claude-opus-5-6", displayName: "Opus 5.6" };
  noteModelNames([{ ...opus, private: true }]);
  expect(hidePrivate(opus.model, streamerModePattern())).toBe("c•••");
  noteModelNames([
    opus,
    { model: "claude-opus-5-6-20261201", displayName: "Opus 5.6" },
    { model: "claude-sonnet-5-6", displayName: "Sonnet 5.6" },
    { model: "claude-opus-5-7", displayName: "Opus 5.7" },
    { model: "claude-sonnet-5-7", displayName: "Sonnet 5.7" },
  ]);
  expect(hidePrivate("claude-opus-5-6 claude-opus-5-6-20261201 Sonnet 5.6 Opus 5.7 Sonnet 5.7", streamerModePattern()))
    .toBe("claude-opus-5-6 claude-opus-5-6-20261201 Sonnet 5.6 O••• S•••");
});

it("gives back what was saved, and nothing when the saved text is broken", () => {
  const cache = names();
  const key = cache.key("project", null);
  cache.write(key, "Ada");
  expect(cache.read(key)).toBe("Ada");
  for (const broken of ["{", "42"]) {
    localStorage.setItem(key, broken);
    expect(cache.read(key)).toBeNull();
  }
});

it("cleans up older versions and old names, but no other cache", () => {
  for (const key of ["names.1.a", "nicknames.1", "names-of-pets.1"]) localStorage.setItem(key, '"x"');
  names({ obsoletePrefixes: ["nicknames"] }).read("names.2");
  expect(Object.keys(localStorage)).toEqual(["names-of-pets.1"]);
});

it("drops the first entries over the limit, never the one in use", () => {
  const cache = names({ maxEntries: 2 });
  for (const name of ["a", "b", "c"]) localStorage.setItem(cache.key(name), `"${name}"`);
  expect(cache.read(cache.key("a"))).toBe("a");
  expect(Object.keys(localStorage)).toEqual([cache.key("a"), cache.key("c")]);
  cache.write(cache.key("d"), "d");
  expect(Object.keys(localStorage)).toEqual([cache.key("c"), cache.key("d")]);
});
