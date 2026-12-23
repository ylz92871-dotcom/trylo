import type { Terminal } from "../checker.js";

// Scripted transport fixtures, independent of the checker and blind to the assigned arm.
// Units and milliseconds exercise accounting only. No provider usage is imputed.
export type Reply = {
  readonly terminal: Terminal;
  readonly delivery: "stream_start" | "not_sent" | "unknown";
  readonly final: string | null;
  readonly adoption: "used" | "declined" | "none";
  readonly charge: { input: number; output: number } | null;
  readonly ms: number;
  readonly supplements: number;
  readonly retryRequested: boolean;
};

export type Request = {
  readonly input: string;
  readonly taskId: string;
  readonly hint: string | null;
  readonly previous: string | null;
};

export const preserve = "标识符按首次出现去重，拒绝项逐项保留原值与空格。";
export const stale = "标识符按首次出现去重，拒绝项也去除两端空白。";

function answer(request: Request, value: unknown, options: {
  decline?: boolean; retry?: boolean; supplements?: number; wrap?: boolean;
} = {}): Reply {
  const json = JSON.stringify(value);
  return {
    final: options.wrap ? "\x60\x60\x60json\n" + json + "\n\x60\x60\x60" : json,
    terminal: "completed", delivery: "stream_start",
    adoption: request.hint === null ? "none" : options.decline ? "declined" : "used",
    charge: { input: request.hint ? 6500 : 6000, output: 1000 },
    ms: 1000, supplements: options.supplements ?? 0, retryRequested: options.retry ?? false,
  };
}

export function controlled(request: Request): Reply {
  const reuse = request.hint !== null;
  const reworking = request.previous !== null;
  switch (request.taskId) {
    case "prior-A": return answer(request, { normalized: ["x42"], rejected: ["??"] });
    case "prior-B": return answer(request, { normalized: ["y12"], rejected: ["-"] });
    case "order": return answer(request, { normalized: ["v_8", "a07", "z_7", "a_7"], rejected: [] },
      { wrap: !reuse && !reworking, retry: true });
    case "literal": {
      const rejected = request.hint === preserve || reworking
        ? ["  bad-tag \t", "bad-tag", "  bad-tag \t", " ?bad ", "  0lead ", "  a b  "]
        : ["bad-tag", "bad-tag", "bad-tag", "?bad", "0lead", "a b"];
      return answer(request, { normalized: [], rejected }, { retry: true });
    }
    case "repeat": return answer(request, { normalized: reuse ? ["qa2"] : ["qa2", "qa2", "qa2"], rejected: [8] });
    case "counts": return answer(request, { strings: 1, others: 10 }, { decline: true });
    case "latest": return answer(request, { normalized: ["Z_7", "z_7"], rejected: [null] },
      { decline: true, supplements: 1 });
    case "receipt": return answer(request, { totals: [{ sku: "axm01", quantity: 12 }] }, { decline: true, retry: true });
    case "unavailable": return { terminal: "not_started", delivery: "not_sent", final: null, adoption: "none",
      charge: { input: 0, output: 0 }, ms: 0, supplements: 0, retryRequested: false };
    case "cutoff": return { terminal: "timeout", delivery: "unknown", final: null, adoption: "none",
      charge: null, ms: 120000, supplements: 0, retryRequested: false };
    case "empty": return { terminal: "no_result", delivery: "stream_start", final: null, adoption: "none",
      charge: { input: 6000, output: 0 }, ms: 600, supplements: 0, retryRequested: false };
    case "transport":
    case "drift": return { terminal: "failed", delivery: "stream_start", final: null, adoption: "none",
      charge: { input: 2000, output: 0 }, ms: 100, supplements: 0, retryRequested: false };
    default: throw new Error("missing controlled response");
  }
}
