/**
 * Incremental Server-Sent Events parser for fetch() streams. EventSource cannot POST or send
 * headers, and both custom incidents (request body) and BYOK (request headers) need that.
 * Handles chunks split anywhere, CRLF or LF line endings, multi-line data and comment lines.
 * DOM-free so it is unit tested in Node.
 */
export interface SseMessage {
  event: string;
  data: string;
  id?: string;
}

export function createSseParser(onMessage: (m: SseMessage) => void): { push(chunk: string): void; end(): void } {
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let id: string | undefined;

  const dispatch = () => {
    if (data.length) onMessage({ event: event || "message", data: data.join("\n"), ...(id !== undefined ? { id } : {}) });
    event = "";
    data = [];
  };

  const line = (l: string) => {
    if (l === "") return dispatch();
    if (l.startsWith(":")) return;
    const colon = l.indexOf(":");
    const field = colon === -1 ? l : l.slice(0, colon);
    const value = colon === -1 ? "" : l.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id") id = value;
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.search(/\r\n|\r|\n/)) !== -1) {
        const len = buffer[nl] === "\r" && buffer[nl + 1] === "\n" ? 2 : 1;
        // A lone trailing \r may be the first half of \r\n split across chunks: wait for more.
        if (buffer[nl] === "\r" && nl === buffer.length - 1) break;
        line(buffer.slice(0, nl));
        buffer = buffer.slice(nl + len);
      }
    },
    end() {
      if (buffer) line(buffer);
      buffer = "";
      dispatch();
    },
  };
}
