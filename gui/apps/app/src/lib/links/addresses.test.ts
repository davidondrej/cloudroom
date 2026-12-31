import { expect, it } from "vitest";
import { getBrowserUrlSecurity, resolveBrowserAddressInput } from "./addresses";

it.each([
  ["example.com/docs", "https://example.com/docs"],
  ["8.8.8.8", "https://8.8.8.8"],
  ["localhost:5173", "http://localhost:5173"],
  ["[0:0:0:0:0:0:0:1]:3000", "http://[0:0:0:0:0:0:0:1]:3000"],
  ["http://192.168.1.4", "http://192.168.1.4"],
])("opens the address %s", (typed, url) => {
  expect(resolveBrowserAddressInput(` ${typed} `)).toBe(url);
});

it.each([
  "10.0.0.1",
  "100.64.0.1",
  "169.254.169.254",
  "172.31.255.255",
  "192.168.1.4:8080",
  "224.0.0.1",
  "printer.local",
  // The URL parser turns both into 127.0.0.1.
  "0x7f.1",
  "2130706433",
  "localhost:99999",
  "[::ffff:127.0.0.1]:80",
  "how to bake bread",
])("searches for %s instead of guessing an address", (typed) => {
  expect(resolveBrowserAddressInput(typed)).toBe(
    `https://www.google.com/search?q=${encodeURIComponent(typed)}`,
  );
});

it.each([
  ["http://localhost:4931/", "none"],
  ["http://127.0.0.1:4931/", "none"],
  ["http://p4931-ab12cd34.localhost:4931/", "none"],
  ["http://192.168.1.4/", "insecure"],
  ["http://localhost.example.com/", "insecure"],
  ["https://example.com/", "secure"],
])("rates the connection of %s as %s", (url, security) => {
  expect(getBrowserUrlSecurity(url)).toBe(security);
});
