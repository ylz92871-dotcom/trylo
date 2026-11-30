import { readEditArtifact } from "../../integration/user-learning/artifact-edit-files.js";
import { runUserPolicyAction, type UserPolicyRequest } from "../../integration/user-learning/artifact-edit-service.js";
import { createFileLedgerPort } from "../../integration/user-learning/ledger-file.js";
import { MAX_EDIT_BYTES } from "../../learning/domains/user/artifact-edit.js";
import { objectValue } from "../../learning/domains/user/semantic-draft.js";
import { decideScopeV2 } from "../../learning/domains/user/scope-v2.js";
import { EXIT_CODES, type ExitCode } from "../../protocol/cli-stream.js";
import type { CliContext } from "./context.js";
import { userLearningRoot, userLearningTurnMode } from "./user-learning-config.js";
import { workspaceIdentity } from "./wiring-catalog.js";

const ref = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096;

function parseRequest(value: unknown): UserPolicyRequest | undefined {
  if (!objectValue(value) || !ref(value.conversationId) || (value.surface !== "code" && value.surface !== "work")) return undefined;
  const base = { conversationId: value.conversationId, surface: value.surface } as const;
  if (value.action === "receipt") return { ...base, action: value.action };
  if (value.action === "retract" && ref(value.receiptId) && ref(value.generation)) {
    return { ...base, action: value.action, receiptId: value.receiptId, generation: value.generation };
  }
  if (!ref(value.path)) return undefined;
  if (value.action === "begin") return { ...base, action: value.action, path: value.path };
  if (value.action === "commit" && ref(value.originId) && ref(value.generation)
    && typeof value.before === "string" && Buffer.byteLength(value.before) <= MAX_EDIT_BYTES) {
    return { ...base, action: value.action, path: value.path, originId: value.originId, generation: value.generation, before: value.before };
  }
  return undefined;
}

export async function handleMemoryPolicy(ctx: CliContext): Promise<ExitCode> {
  let request: UserPolicyRequest | undefined;
  try { request = parseRequest(JSON.parse(await ctx.readStdin())); }
  catch {
    ctx.stderr("memory artifact-edit: invalid JSON request\n");
    return EXIT_CODES.USAGE;
  }
  if (request === undefined) return EXIT_CODES.USAGE;
  if (userLearningTurnMode(ctx.env) === "off") {
    ctx.stdout('{"status":"none"}\n');
    return EXIT_CODES.OK;
  }

  const workspaceId = workspaceIdentity(ctx.cwd);
  const result = runUserPolicyAction({ ledger: createFileLedgerPort(userLearningRoot(ctx.homeDir, ctx.env)),
    userId: decideScopeV2({ workspaceId }).identity.userId, workspaceId,
    now: ctx.now(), request, read: relative => readEditArtifact(ctx.cwd, relative) });
  ctx.stdout(`${JSON.stringify(result)}\n`);
  return EXIT_CODES.OK;
}
