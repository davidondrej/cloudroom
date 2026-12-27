import { describe, expect, it } from "vitest";
import {
  MAX_CHUNK_BYTES,
  chunkBody,
  decodeFrame,
  encodeFrame,
  type Frame,
} from "../src/index.js";

function roundTrip(frame: Frame): Frame {
  return decodeFrame(encodeFrame(frame));
}

describe("frame round-trips", () => {
  it("open-http without target", () => {
    const frame: Frame = {
      type: "open-http",
      streamId: 7,
      method: "POST",
      path: "/api/v1/threads?limit=5",
      headers: [
        ["content-type", "application/json"],
        ["accept", "*/*"],
      ],
      hasBody: true,
    };
    const out = roundTrip(frame);
    expect(out).toEqual(frame);
    expect(out.type).toBe("open-http");
    if (out.type !== "open-http") throw new Error("unreachable");
    expect(out.target).toBeUndefined();
  });

  it("open-http with target", () => {
    const frame: Frame = {
      type: "open-http",
      streamId: 7,
      method: "GET",
      path: "/",
      headers: [],
      hasBody: false,
      target: "8000",
    };
    expect(roundTrip(frame)).toEqual(frame);
  });

  it("open-http encoded without target decodes with target undefined", () => {
    const encoded = encodeFrame({
      type: "open-http",
      streamId: 1,
      method: "GET",
      path: "/",
      headers: [],
      hasBody: false,
    });
    const payload = new TextDecoder().decode(encoded.subarray(5));
    expect(payload).not.toContain("target");
    const out = decodeFrame(encoded);
    if (out.type !== "open-http") throw new Error("unreachable");
    expect(out.target).toBeUndefined();
  });

  it("body-chunk preserves bytes exactly", () => {
    const data = new Uint8Array(1000);
    for (let i = 0; i < data.length; i++) data[i] = i % 256;
    const out = roundTrip({ type: "body-chunk", streamId: 0xffffffff, data });
    expect(out.type).toBe("body-chunk");
    if (out.type !== "body-chunk") throw new Error("unreachable");
    expect(out.streamId).toBe(0xffffffff);
    expect(Array.from(out.data)).toEqual(Array.from(data));
  });

  it("body-end", () => {
    expect(roundTrip({ type: "body-end", streamId: 3 })).toEqual({
      type: "body-end",
      streamId: 3,
    });
  });

  it("resp-head", () => {
    const frame: Frame = {
      type: "resp-head",
      streamId: 12,
      status: 204,
      headers: [["x-thing", "value with spaces / unicode ✓"]],
    };
    expect(roundTrip(frame)).toEqual(frame);
  });

  it("open-ws without target", () => {
    const open: Frame = {
      type: "open-ws",
      streamId: 20,
      path: "/ws",
      headers: [["cookie", "a=b"]],
      protocols: ["bb.v1"],
    };
    const out = roundTrip(open);
    expect(out).toEqual(open);
    if (out.type !== "open-ws") throw new Error("unreachable");
    expect(out.target).toBeUndefined();
  });

  it("open-ws with target", () => {
    const open: Frame = {
      type: "open-ws",
      streamId: 21,
      path: "/ws",
      headers: [],
      protocols: [],
      target: "5173",
    };
    expect(roundTrip(open)).toEqual(open);
  });

  it("open-ws encoded without target decodes with target undefined", () => {
    const encoded = encodeFrame({
      type: "open-ws",
      streamId: 2,
      path: "/ws",
      headers: [],
      protocols: [],
    });
    const payload = new TextDecoder().decode(encoded.subarray(5));
    expect(payload).not.toContain("target");
    const out = decodeFrame(encoded);
    if (out.type !== "open-ws") throw new Error("unreachable");
    expect(out.target).toBeUndefined();
  });

  it("ws-open-ack / ws-data / close-stream", () => {
    expect(
      roundTrip({ type: "ws-open-ack", streamId: 20, protocol: null }),
    ).toEqual({
      type: "ws-open-ack",
      streamId: 20,
      protocol: null,
    });
    expect(
      roundTrip({ type: "ws-open-ack", streamId: 20, protocol: "bb.v1" }),
    ).toEqual({
      type: "ws-open-ack",
      streamId: 20,
      protocol: "bb.v1",
    });

    const text = roundTrip({
      type: "ws-data",
      streamId: 20,
      isBinary: false,
      data: new TextEncoder().encode("hello"),
    });
    if (text.type !== "ws-data") throw new Error("unreachable");
    expect(text.isBinary).toBe(false);
    expect(new TextDecoder().decode(text.data)).toBe("hello");

    const binary = roundTrip({
      type: "ws-data",
      streamId: 20,
      isBinary: true,
      data: new Uint8Array([0, 1, 2, 255]),
    });
    if (binary.type !== "ws-data") throw new Error("unreachable");
    expect(binary.isBinary).toBe(true);

    expect(
      roundTrip({
        type: "close-stream",
        streamId: 20,
        code: 1000,
        reason: "done",
      }),
    ).toEqual({
      type: "close-stream",
      streamId: 20,
      code: 1000,
      reason: "done",
    });
  });

  it("decodes from an ArrayBuffer (worker message shape)", () => {
    const encoded = encodeFrame({ type: "body-end", streamId: 9 });
    const copy = new ArrayBuffer(encoded.length);
    new Uint8Array(copy).set(encoded);
    expect(decodeFrame(copy)).toEqual({ type: "body-end", streamId: 9 });
  });

  it("decodes offset Uint8Array views without copying binary payloads", () => {
    const encodedChunk = encodeFrame({
      type: "body-chunk",
      streamId: 42,
      data: new Uint8Array([10, 20, 30]),
    });
    const backing = new Uint8Array(encodedChunk.length + 11);
    backing.set(encodedChunk, 7);
    const slice = backing.subarray(7, 7 + encodedChunk.length);
    const decoded = decodeFrame(slice);
    expect(decoded.type).toBe("body-chunk");
    if (decoded.type !== "body-chunk") throw new Error("unreachable");
    expect(decoded.streamId).toBe(42);
    expect(decoded.data.buffer).toBe(backing.buffer);
    expect(Array.from(decoded.data)).toEqual([10, 20, 30]);

    const encodedWs = encodeFrame({
      type: "ws-data",
      streamId: 43,
      isBinary: true,
      data: new Uint8Array([9, 8, 7]),
    });
    const wsBacking = new Uint8Array(encodedWs.length + 5);
    wsBacking.set(encodedWs, 3);
    const wsDecoded = decodeFrame(wsBacking.subarray(3, 3 + encodedWs.length));
    expect(wsDecoded.type).toBe("ws-data");
    if (wsDecoded.type !== "ws-data") throw new Error("unreachable");
    expect(wsDecoded.streamId).toBe(43);
    expect(wsDecoded.isBinary).toBe(true);
    expect(wsDecoded.data.buffer).toBe(wsBacking.buffer);
    expect(Array.from(wsDecoded.data)).toEqual([9, 8, 7]);
  });
});

function rawJsonFrame(tag: number, streamId: number, json: string): Uint8Array {
  const payload = new TextEncoder().encode(json);
  const out = new Uint8Array(5 + payload.length);
  out[0] = tag;
  new DataView(out.buffer).setUint32(1, streamId);
  out.set(payload, 5);
  return out;
}

describe("validation", () => {
  it("rejects out-of-range stream ids", () => {
    expect(() => encodeFrame({ type: "body-end", streamId: -1 })).toThrow(
      /out of range/,
    );
    expect(() => encodeFrame({ type: "body-end", streamId: 2 ** 32 })).toThrow(
      /out of range/,
    );
  });

  it("rejects oversized chunks and truncated/unknown frames", () => {
    expect(() =>
      encodeFrame({
        type: "body-chunk",
        streamId: 1,
        data: new Uint8Array(MAX_CHUNK_BYTES + 1),
      }),
    ).toThrow(/exceeds MAX_CHUNK_BYTES/);
    expect(() => decodeFrame(new Uint8Array([1, 0, 0]))).toThrow(/too short/);
    expect(() => decodeFrame(new Uint8Array([99, 0, 0, 0, 1]))).toThrow(
      /unknown frame type/,
    );
    expect(() => decodeFrame(new Uint8Array([7, 0, 0, 0, 1]))).toThrow(
      /missing binary flag/,
    );
  });

  it("rejects malformed JSON metadata", () => {
    const bad = new Uint8Array(5 + 3);
    bad[0] = 1;
    bad.set(new TextEncoder().encode("{no"), 5);
    expect(() => decodeFrame(bad)).toThrow(/malformed open-http/);
  });

  it("rejects null, array, and wrong-typed payloads for every JSON frame type", () => {
    const cases: Array<{ tag: number; kind: string; payloads: string[] }> = [
      {
        tag: 1,
        kind: "open-http",
        payloads: [
          "null",
          "[]",
          '"str"',
          JSON.stringify({
            method: "GET",
            path: "/",
            headers: null,
            hasBody: false,
          }),
          JSON.stringify({
            method: "GET",
            path: 5,
            headers: [],
            hasBody: false,
          }),
          JSON.stringify({
            method: "GET",
            path: "/",
            headers: [[1, 2]],
            hasBody: false,
          }),
          JSON.stringify({
            method: "GET",
            path: "/",
            headers: [["a"]],
            hasBody: false,
          }),
          JSON.stringify({
            method: "GET",
            path: "/",
            headers: [],
            hasBody: "no",
          }),
          JSON.stringify({
            method: 123,
            path: "/",
            headers: [],
            hasBody: false,
          }),
        ],
      },
      {
        tag: 4,
        kind: "resp-head",
        payloads: [
          "null",
          "[]",
          JSON.stringify({ status: "200", headers: [] }),
          JSON.stringify({ status: 200.5, headers: [] }),
          JSON.stringify({ status: 200, headers: null }),
          JSON.stringify({ status: 200, headers: [["k", 1]] }),
        ],
      },
      {
        tag: 5,
        kind: "open-ws",
        payloads: [
          "null",
          "[]",
          JSON.stringify({ path: 5, headers: [], protocols: [] }),
          JSON.stringify({ path: "/ws", headers: null, protocols: [] }),
          JSON.stringify({ path: "/ws", headers: [], protocols: [1] }),
          JSON.stringify({ path: "/ws", headers: [], protocols: null }),
        ],
      },
      {
        tag: 6,
        kind: "ws-open-ack",
        payloads: [
          "null",
          "[]",
          JSON.stringify({ protocol: 42 }),
          JSON.stringify({}),
        ],
      },
      {
        tag: 8,
        kind: "close-stream",
        payloads: [
          "null",
          "[]",
          JSON.stringify({ code: "1000", reason: "ok" }),
          JSON.stringify({ code: 1000.2, reason: "ok" }),
          JSON.stringify({ code: 1000, reason: null }),
        ],
      },
    ];

    for (const { tag, kind, payloads } of cases) {
      for (const json of payloads) {
        expect(
          () => decodeFrame(rawJsonFrame(tag, 7, json)),
          `${kind}: ${json}`,
        ).toThrow(`tunnel-contract: malformed ${kind} frame payload`);
      }
    }
  });

  it("prevents JSON payload keys from overriding frame type or streamId and ignores extra keys or non-string target", () => {
    const close = decodeFrame(
      rawJsonFrame(
        8,
        7,
        JSON.stringify({
          type: "open-ws",
          streamId: 99,
          code: 1000,
          reason: "done",
          extra: "ignored",
        }),
      ),
    );
    expect(close).toEqual({
      type: "close-stream",
      streamId: 7,
      code: 1000,
      reason: "done",
    });

    const resp = decodeFrame(
      rawJsonFrame(
        4,
        12,
        JSON.stringify({
          type: "close-stream",
          streamId: 999,
          status: 200,
          headers: [["x-ok", "1"]],
          extra: true,
        }),
      ),
    );
    expect(resp).toEqual({
      type: "resp-head",
      streamId: 12,
      status: 200,
      headers: [["x-ok", "1"]],
    });

    const openHttp = decodeFrame(
      rawJsonFrame(
        1,
        3,
        JSON.stringify({
          type: "close-stream",
          streamId: 88,
          method: "GET",
          path: "/",
          headers: [],
          hasBody: false,
          target: 8000,
          unknownField: { nested: true },
        }),
      ),
    );
    expect(openHttp).toEqual({
      type: "open-http",
      streamId: 3,
      method: "GET",
      path: "/",
      headers: [],
      hasBody: false,
    });

    const openWs = decodeFrame(
      rawJsonFrame(
        5,
        4,
        JSON.stringify({
          type: "resp-head",
          streamId: 77,
          path: "/ws",
          headers: [],
          protocols: [],
          target: null,
          futureFlag: 1,
        }),
      ),
    );
    expect(openWs).toEqual({
      type: "open-ws",
      streamId: 4,
      path: "/ws",
      headers: [],
      protocols: [],
    });
  });
});

describe("chunkBody", () => {
  it("splits at MAX_CHUNK_BYTES and reassembles losslessly", () => {
    const data = new Uint8Array(MAX_CHUNK_BYTES * 2 + 123);
    for (let i = 0; i < data.length; i += 4096) data[i] = (i / 4096) % 256;
    const chunks = [...chunkBody(5, data)];
    expect(chunks.length).toBe(3);
    expect(chunks[0].data.length).toBe(MAX_CHUNK_BYTES);
    expect(chunks[2].data.length).toBe(123);
    const total = new Uint8Array(data.length);
    let offset = 0;
    for (const chunk of chunks) {
      total.set(chunk.data, offset);
      offset += chunk.data.length;
    }
    expect(total.findIndex((byte, i) => byte !== data[i])).toBe(-1);
  });

  it("yields nothing for an empty body", () => {
    expect([...chunkBody(5, new Uint8Array(0))]).toEqual([]);
  });
});
