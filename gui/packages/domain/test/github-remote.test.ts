import { describe, expect, it } from "vitest";
import { parseGithubRemote } from "../src/github-remote.js";

describe("parseGithubRemote", () => {
  it.each([
    ["https://github.com/acme/app", "acme/app"],
    ["https://github.com/acme/app.git", "acme/app"],
    ["https://github.com/acme/app/", "acme/app"],
    ["https://github.com/acme/app.git/", "acme/app"],
    ["git@github.com:acme/app.git", "acme/app"],
    ["git@github.com:acme/app", "acme/app"],
    ["git@github.com:/acme/app.git", "acme/app"],
    ["github.com:acme/app", "acme/app"],
    ["ssh://git@github.com/acme/app.git", "acme/app"],
    ["ssh://git@github.com:22/acme/app.git", "acme/app"],
    ["ssh://git@ssh.github.com:443/acme/app.git", "acme/app"],
    ["git+ssh://git@github.com/acme/app.git", "acme/app"],
    ["ssh+git://git@github.com/acme/app.git", "acme/app"],
    ["git://github.com/acme/app.git", "acme/app"],
    ["http://github.com/acme/app", "acme/app"],
    ["https://user@github.com/acme/app", "acme/app"],
    ["https://x-access-token:SECRET@github.com/acme/app.git", "acme/app"],
    ["https://www.github.com/acme/app", "acme/app"],
    ["HTTPS://GitHub.COM/Acme/My_App.v2.GIT", "Acme/My_App.v2"],
    ["ssh://git@GitHub.com/acme/app", "acme/app"],
    ["git@GITHUB.COM:acme/app.git", "acme/app"],
    ["  https://github.com/acme/app.git\n", "acme/app"],
  ])("reads %j as %s", (remote, repo) => {
    expect(parseGithubRemote(remote)).toBe(repo);
  });

  it.each([
    null,
    undefined,
    "",
    "acme/app",
    "https://notgithub.com/acme/app",
    "git@notgithub.com:acme/app.git",
    "https://github.com.evil.com/acme/app",
    "https://evil.com/github.com/acme/app",
    "https://gist.github.com/acme/0123abcd",
    "https://github.example.com/acme/app",
    "https://gitlab.com/acme/app",
    "https://github.com/acme",
    "https://github.com/acme/app/tree/main",
    "https://github.com//acme/app",
    "https://github.com/acme/app?tab=readme",
    "https://github.com/acme/app#readme",
    "https://github.com/acme/app%20x",
    "https://github.com/acme/..",
    "https://github.com/acme/app name",
    "https://git\thub.com/acme/app",
    "https://github.com\\acme\\app",
    "file:///github.com/acme/app",
    "ftp://github.com/acme/app",
    "git+https://github.com/acme/app.git",
    "/Users/me/github.com/acme/app",
    "C:\\code\\github.com\\acme\\app",
    "../github.com:acme/app",
  ])("rejects %j", (remote) => {
    expect(parseGithubRemote(remote)).toBeNull();
  });
});
