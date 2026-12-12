import { describe, expect, it } from "vitest";
import { createSseParser, type SseMessage } from "../web/src/sse";

const collect = (chunks: string[]) => {
  const out: SseMessage[] = [];
  const p = createSseParser((m) => out.push(m));
  for (const c of chunks) p.push(c);
  p.end();
  return out;
};

describe("SSE parser", () => {
  const stream = 'event: run\ndata: {"a":1}\n\nevent: run\ndata: {"b":2}\n\n';

  it("parses whole messages", () => {
    expect(collect([stream])).toEqual([
      { event: "run", data: '{"a":1}' },
      { event: "run", data: '{"b":2}' },
    ]);
  });

  it("gives the same result however the stream is chunked", () => {
    const whole = collect([stream]);
    for (let i = 1; i < stream.length; i++) expect(collect([stream.slice(0, i), stream.slice(i)])).toEqual(whole);
    expect(collect([...stream])).toEqual(whole);
  });

  it("handles CRLF, including a CR and LF split across chunks", () => {
    const crlf = stream.replaceAll("\n", "\r\n");
    expect(collect([crlf])).toEqual(collect([stream]));
    const at = crlf.indexOf("\r\n") + 1;
    expect(collect([crlf.slice(0, at), crlf.slice(at)])).toEqual(collect([stream]));
  });

  it("joins multi-line data, skips comments and keeps ids", () => {
    expect(collect([": keepalive\n\nid: 7\ndata: one\ndata:two\n\n"])).toEqual([{ event: "message", data: "one\ntwo", id: "7" }]);
  });

  it("flushes a final message without a trailing blank line", () => {
    expect(collect(["event: run\ndata: x"])).toEqual([{ event: "run", data: "x" }]);
  });
});
