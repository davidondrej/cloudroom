import { describe, expect, it } from "vitest";
import {
  isCloudPreviewUrl,
  isLocalOnlyUrl,
  isLoopbackHostname,
  localPages,
} from "./loopback-hostname";

describe("isLoopbackHostname", () => {
  it.each([
    "localhost",
    "LOCALHOST.",
    "bb.localhost",
    "pr1608.bb.localhost",
    "127.0.0.1",
    "127.255.255.254",
    "::1",
    "[::1]",
  ])("recognizes %s as loopback", (hostname) => {
    expect(isLoopbackHostname(hostname)).toBe(true);
  });

  it.each([
    "localhost.example.com",
    "notlocalhost",
    "127.example.com",
    "127.0.0.256",
    "0127.0.0.1",
    "128.0.0.1",
  ])("does not classify %s as loopback", (hostname) => {
    expect(isLoopbackHostname(hostname)).toBe(false);
  });
});

describe("isLocalOnlyUrl", () => {
  it.each([
    "http://127.0.0.1:38886",
    "http://localhost:38886",
    "http://[::1]:38886",
    "http://0.0.0.0:38886",
    "http://[::]:38886",
    "http://[::ffff:127.0.0.1]:38886",
  ])("recognizes %s as local-only", (url) => {
    expect(isLocalOnlyUrl(url)).toBe(true);
  });

  it.each([
    "https://mac.tailnet.ts.net",
    "http://192.168.1.10:38886",
    "http://[::ffff:192.168.1.10]:38886",
    "not a url",
  ])("does not treat %s as local-only", (url) => {
    expect(isLocalOnlyUrl(url)).toBe(false);
  });
});

it("recognizes only room-cli preview links as Cloud previews (#141)", () => {
  expect(isCloudPreviewUrl("http://p3000-1a2b3c4d.localhost:51234/a")).toBe(
    true,
  );
  expect(isCloudPreviewUrl("http://localhost:3000")).toBe(false);
  expect(isCloudPreviewUrl("http://pr1608.bb.localhost:3000")).toBe(false);
});

it("finds the pages a reply links to: root addresses only, once each, and none in code", () => {
  const reply = [
    "Run `curl http://localhost:3000`, then open [the site](http://localhost:5173/) at http://localhost:5173.",
    "```sh\nopen http://localhost:4000\n```",
    "In Cloud: http://p5173-1a2b3c4d.localhost:38886. Also http://127.0.0.1:8080, and is it http://localhost:9000?",
    "Not these: http://localhost:5174/pricing, http://localhost:5175?tab=2, http://localhost:5176/#/app, http://localhost:99999, https://localhost.example.com:80",
  ].join("\n");
  expect(localPages(reply)).toEqual(["http://localhost:5173", "http://p5173-1a2b3c4d.localhost:38886", "http://127.0.0.1:8080", "http://localhost:9000"]);
  expect([true, false].map((cloud) => localPages(reply, cloud).length)).toEqual([1, 3]);
  expect(localPages("Nothing runs yet.")).toEqual([]);
});
