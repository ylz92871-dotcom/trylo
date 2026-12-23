import { TextDecoder } from "node:util";
import type { Utf8OutputSink } from "./utf8-output.js";

/**
 * ConPTY normally supplies UTF-8. Legacy processes can also write GBK bytes to
 * the same stream. Prefer a valid UTF-8 scalar and only try GBK when UTF-8 is
 * impossible. Byte sequences valid in both encodings are inherently ambiguous.
 */
export function createWindowsOutputSink(accept: (bytes: Buffer) => void): Utf8OutputSink {
  const gbk = new TextDecoder("gbk", { fatal: true });
  let carry = Buffer.alloc(0);
  let ended = false;

  const decode = (bytes: Buffer, final: boolean): void => {
    const input = carry.length === 0 ? bytes : Buffer.concat([carry, bytes]);
    let cursor = 0;
    let utf8Start = 0;
    const parts: string[] = [];

    while (cursor < input.length) {
      const utf8 = utf8Width(input, cursor);
      if (utf8 > 0) {
        cursor += utf8;
        continue;
      }
      if (!final && (utf8 < 0 || (cursor + 1 === input.length && isGbkLead(input[cursor]!)))) break;

      parts.push(input.toString("utf8", utf8Start, cursor));
      const pair = input.subarray(cursor, cursor + 2);
      const legacy = decodeGbkPair(pair, gbk);
      parts.push(legacy ?? "\uFFFD");
      cursor += legacy === undefined ? 1 : 2;
      utf8Start = cursor;
    }

    parts.push(input.toString("utf8", utf8Start, cursor));
    carry = Buffer.from(input.subarray(cursor));
    const text = parts.join("");
    if (text.length > 0) accept(Buffer.from(text, "utf8"));
  };

  return {
    write(chunk) { if (!ended) decode(chunk, false); },
    end() {
      if (ended) return;
      ended = true;
      decode(Buffer.alloc(0), true);
    },
  };
}

/** Valid width, zero for malformed input, or -1 for an incomplete scalar. */
function utf8Width(bytes: Buffer, offset: number): number {
  const lead = bytes[offset]!;
  if (lead <= 0x7f) return 1;
  const width = lead >= 0xc2 && lead <= 0xdf ? 2
    : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
  if (width === 0) return 0;

  for (let i = 1; i < width; i++) {
    const byte = bytes[offset + i];
    if (byte === undefined) return -1;
    const minimum = i === 1 && lead === 0xe0 ? 0xa0 : i === 1 && lead === 0xf0 ? 0x90 : 0x80;
    const maximum = i === 1 && lead === 0xed ? 0x9f : i === 1 && lead === 0xf4 ? 0x8f : 0xbf;
    if (byte < minimum || byte > maximum) return 0;
  }

  return width;
}

const isGbkLead = (byte: number): boolean => byte >= 0x81 && byte <= 0xfe;

function decodeGbkPair(pair: Buffer, decoder: TextDecoder): string | undefined {
  const trail = pair[1];
  if (!isGbkLead(pair[0]!) || trail === undefined || trail < 0x40 || trail === 0x7f || trail > 0xfe) return undefined;

  try {
    return decoder.decode(pair);
  } catch {
    return undefined; // An unmapped byte pair falls back to replacement.
  }
}
