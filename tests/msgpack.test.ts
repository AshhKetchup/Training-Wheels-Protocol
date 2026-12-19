import { describe, expect, test } from "bun:test";
import {
  decodeMsgpack,
  encodeMsgpack,
  MsgpackExt,
  MsgpackStreamDecoder,
} from "../src/server/adapters/msgpack.js";

describe("msgpack codec", () => {
  test("round-trips primitives, collections, unicode, and ext handles", () => {
    const payload = [
      0,
      42,
      "nvim_buf_set_lines",
      [
        new MsgpackExt(0, new Uint8Array([1])),
        0,
        -1,
        false,
        ["const x = 'héllo 🚀';", "export { x };"],
        { nested: { count: 1024, negative: -500, ratio: 3.5, empty: null } },
      ],
    ];

    const encoded = encodeMsgpack(payload);
    const decoded = decodeMsgpack(encoded) as unknown[];

    expect(decoded[0]).toBe(0);
    expect(decoded[1]).toBe(42);
    expect(decoded[2]).toBe("nvim_buf_set_lines");
    const params = decoded[3] as unknown[];
    expect(params[0]).toBeInstanceOf(MsgpackExt);
    expect((params[0] as MsgpackExt).type).toBe(0);
    expect(Array.from((params[0] as MsgpackExt).data)).toEqual([1]);
    expect(params[2]).toBe(-1);
    expect(params[3]).toBe(false);
    expect(params[4]).toEqual(["const x = 'héllo 🚀';", "export { x };"]);
    expect(params[5]).toEqual({
      nested: { count: 1024, negative: -500, ratio: 3.5, empty: null },
    });
  });

  test("decodes fragmented and concatenated frames incrementally", () => {
    const f1 = encodeMsgpack([1, 1, null, { mode: "n", blocking: false }]);
    const f2 = encodeMsgpack([1, 2, null, ["line 1", "line 2"]]);
    const combined = new Uint8Array(f1.length + f2.length);
    combined.set(f1, 0);
    combined.set(f2, f1.length);

    const stream = new MsgpackStreamDecoder();
    const out: unknown[] = [];
    for (let i = 0; i < combined.length; i += 3) {
      out.push(...stream.push(combined.subarray(i, i + 3)));
    }

    expect(out).toEqual([
      [1, 1, null, { mode: "n", blocking: false }],
      [1, 2, null, ["line 1", "line 2"]],
    ]);
  });
});
