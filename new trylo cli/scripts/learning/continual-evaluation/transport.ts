import { type Terminal } from "../paired-evaluation/checker.js";
import { type PublicInput } from "./cases/corpus.js";
import { controlled } from "./cases/respond.js";
import { controls, type Model, offline } from "./protocol.js";

export type Prompt = { input: PublicInput; hint: string | null; previous: string | null };
export type Reply = {
  contextChars?: number; terminal: Terminal; final: string | null; adoption: "used" | "declined" | "unknown" | "none";
  delivery: "accepted" | "unknown" | "not_sent"; retryRequested: boolean;
  usage: { input: number; output: number } | null;
};
export type Transport = { model: Model; send(prompt: Prompt): Promise<Reply> };

export const local: Transport = { model: offline, async send({ input, hint, previous }) {
  const reply = controlled(input, hint, previous);
  return { ...reply, delivery: "accepted", terminal: "completed",
    usage: { input: Buffer.byteLength(JSON.stringify(input)) + Buffer.byteLength(previous ?? ""),
      output: Buffer.byteLength(reply.final) } };
} };

export function absent(terminal: Exclude<Terminal, "completed">): Reply {
  const none = terminal === "not_started";
  return { terminal, adoption: "none", final: null, delivery: none ? "not_sent" : "unknown",
    retryRequested: false, usage: none ? { input: 0, output: 0 } : null };
}

export function debit(reply: Reply) {
  if ((reply.final !== null || reply.adoption === "used") && reply.delivery !== "accepted") {
    throw new Error("unconfirmed exposure");
  }
  if (reply.usage === null) return { known: 0, held: controls.attempt };
  const { input, output } = reply.usage;
  if (![input, output].every(n => Number.isSafeInteger(n) && n >= 0) ||
    input + output > controls.attempt || output > controls.output) throw new Error("request exceeded reservation");
  return { known: input + output, held: 0 };
}
