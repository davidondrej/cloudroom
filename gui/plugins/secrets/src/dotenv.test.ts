import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { assertNoDuplicateAssignments, reconcileDotenv } from "./dotenv.js";

describe("dotenv reconciliation", () => {
  it("updates requested assignments and preserves unrelated bytes and CRLF", () => {
    const source =
      "# config\r\nexport API_KEY = old # keep this\r\nOTHER=value\r\n";
    const result = reconcileDotenv(source, {
      API_KEY: "new secret",
      TOKEN: "tok\\en",
    });

    expect(result).toEqual({
      content:
        "# config\r\nexport API_KEY = 'new secret' # keep this\r\nOTHER=value\r\nTOKEN='tok\\en'\r\n",
      added: 1,
      updated: 1,
      unchanged: 0,
    });
    expect(parseEnv(result.content)).toMatchObject({
      API_KEY: "new secret",
      TOKEN: "tok\\en",
    });
  });

  it("round-trips quote and backslash combinations through dotenv", () => {
    const values = {
      SINGLE: "it's secret",
      BOTH: `both ' and " quotes`,
      SLASH_N: String.raw`it's\\not-a-newline`,
    };
    const result = reconcileDotenv("", values);
    expect(result.content).toBe(
      [
        `SINGLE="it's secret"`,
        `BOTH=both ' and " quotes`,
        String.raw`SLASH_N=it's\\not-a-newline`,
        "",
      ].join("\n"),
    );
    expect(parseEnv(result.content)).toEqual(values);
  });

  it("writes plain tokens unquoted so docker --env-file reads them", () => {
    const values = { A: "sk-FAKE.1:2@3%4+5,6/7_-", B: "a b" };
    const { content } = reconcileDotenv("A='old'\n", values);
    expect(content).toBe("A=sk-FAKE.1:2@3%4+5,6/7_-\nB='a b'\n");
    expect(parseEnv(content)).toEqual(values);
    expect(reconcileDotenv(content, values).unchanged).toBe(2);
  });

  it("rejects duplicate active assignments before collecting secrets", () => {
    expect(() =>
      assertNoDuplicateAssignments("API_KEY=one\nexport API_KEY=two\n", [
        "API_KEY",
      ]),
    ).toThrow("duplicate assignments for API_KEY");
  });

  it("rejects multiline quoted values instead of rewriting inside them", () => {
    const source = [
      'CERT="-----BEGIN-----',
      "API_KEY=inner",
      '-----END-----"',
      "",
    ].join("\n");

    expect(() => reconcileDotenv(source, { API_KEY: "replacement" })).toThrow(
      "multiline quoted values cannot be reconciled safely",
    );
  });
});
