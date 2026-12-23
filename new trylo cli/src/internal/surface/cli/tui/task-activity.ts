import type { SessionRecord } from "../../../ports/session.js";
import type { CliFileMutation, CliStreamEvent } from "../../../protocol/cli-stream.js";
import type { GeneratedMediaArtifact } from "../../../protocol/generated-media.js";
import { parseJournalEnvelope } from "../../../protocol/validate.js";
import { createStreamTranslator } from "../stream-projection.js";
import type { ToolCallFact } from "./state.js";
import { toolSucceeded } from "./tool-view.js";

export { showTaskActivity, taskActivityDetails, taskActivitySummary } from "./task-panel.js";

type MemberEvent = Extract<CliStreamEvent, { type: "subagent" }>;
type ToolResult = Extract<CliStreamEvent, { type: "tool_result" }>;

export type TaskMember = Omit<MemberEvent, "observation"> & {
  readonly report?: { readonly state: "progress" | "blocked" | "ready"; readonly text: string };
  readonly historical?: boolean;
};

export type TaskTodo = {
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly activeForm?: string;
};

/** A patch can commit many paths. Preserve each receipt without copying the session on every edit. */
type ChangeBatch = {
  readonly tool: string;
  readonly files: readonly CliFileMutation[];
  readonly media: readonly GeneratedMediaArtifact[];
  readonly fileCount: number;
  readonly mediaCount: number;
  readonly previous: ChangeBatch | undefined;
};

export type TaskActivity = {
  readonly members?: ReadonlyMap<string, TaskMember>;
  readonly todos?: readonly TaskTodo[];
  readonly changes?: ChangeBatch;
};

function previousFacts(previous: TaskMember | undefined, round: number | undefined): Partial<TaskMember> {
  if (!previous) return {};
  if (round === undefined || round <= (previous.round ?? 0)) return previous;

  const { activity, report, result, delivery, ...identity } = previous;
  return identity;
}

function toolActivity(event: MemberEvent): MemberEvent["activity"] {
  if (event.activity) return event.activity;
  const observation = event.observation;
  if (observation?.kind === "tool" && observation.tool) {
    return { kind: "tool", id: observation.id, tool: observation.tool };
  }
  if (observation?.kind === "result" && observation.ok !== undefined) {
    return { kind: "result", id: observation.id, ok: observation.ok, ...(observation.tool ? { tool: observation.tool } : {}) };
  }
  return undefined;
}

function memberAfter(previous: TaskActivity | undefined, event: MemberEvent): TaskActivity | undefined {
  const current = previous?.members?.get(event.id);
  if (event.kind !== "spawn" && (current?.kind === "end" || (event.round ?? Infinity) < (current?.round ?? 0))) return previous;

  const members = new Map(previous?.members);
  if (event.resumedFrom) members.delete(event.resumedFrom);

  // Tool activity carries no input or output. Discard raw observations, including thinking.
  const { observation, ...facts } = event;
  const prior = previousFacts(event.kind === "spawn" ? undefined : current, event.round);
  const member = { ...prior, ...facts, historical: false };
  const update = toolActivity(event);

  if (update) {
    member.activity = update.kind === "result" && !update.tool && prior.activity?.id === update.id && prior.activity.tool
      ? { ...update, tool: prior.activity.tool } : update;
  }
  if (observation?.kind === "report" && observation.reportState && observation.text) {
    member.report = { state: observation.reportState, text: observation.text };
  }

  members.set(event.id, member);
  return { ...previous, members };
}

function isTodo(item: unknown): item is TaskTodo {
  return typeof item === "object" && item !== null && "content" in item
    && typeof item.content === "string" && item.content.trim().length > 0
    && "status" in item && (item.status === "pending" || item.status === "in_progress" || item.status === "completed")
    && (!("activeForm" in item) || typeof item.activeForm === "string");
}

/** todo_write replaces the whole list. A changed or truncated echo is never a partial edit. */
function todoSnapshot(event: ToolResult, call: ToolCallFact | undefined): readonly TaskTodo[] | undefined {
  const name = event.name ?? call?.name;
  let todos: unknown;

  if (name === "todo_write" && call?.name === name) {
    todos = call.input?.todos;
  } else if (name === "todo_read" && !event.truncated) {
    if (event.output === "todo list is empty") return [];
    try {
      const value: unknown = JSON.parse(event.output);
      if (value && typeof value === "object" && "todos" in value) todos = value.todos;
    } catch {
      return undefined;
    }
  }

  return Array.isArray(todos) && todos.every(isTodo) ? todos : undefined;
}

export function taskActivityAfter(
  previous: TaskActivity | undefined, event: CliStreamEvent, call?: ToolCallFact,
): TaskActivity | undefined {
  if (event.type === "subagent") return memberAfter(previous, event);
  if (event.type !== "tool_result" || !toolSucceeded(event.status)) return previous;

  const todos = todoSnapshot(event, call);
  const files = event.fileChanges ?? [];
  const media = event.generatedMedia ?? [];
  let next = todos === undefined ? previous : { ...previous, todos };

  if (files.length || media.length) {
    const changes: ChangeBatch = {
      tool: event.name ?? call?.name ?? event.toolCallId, files, media,
      fileCount: files.length + (previous?.changes?.fileCount ?? 0),
      mediaCount: media.length + (previous?.changes?.mediaCount ?? 0),
      previous: previous?.changes,
    };
    next = { ...next, changes };
  }
  // A cleared last list also removes the live progress rail.
  if (next && !next.todos?.length && !next.members && !next.changes) return undefined;
  return next;
}

/** Reuse the live translator, including split-result assembly and late member events. */
export function restoredTaskActivity(records: readonly SessionRecord[]): TaskActivity | undefined {
  let activity: TaskActivity | undefined;
  let translator = createStreamTranslator();
  let turnId: string | undefined;
  const calls = new Map<string, ToolCallFact>();

  for (const record of records) {
    if (record.type !== "envelope") continue;
    const parsed = parseJournalEnvelope(record.payload.envelope);
    if (!parsed.ok) continue;

    const { envelope } = parsed;
    if (!envelope.kind.startsWith("subagent_") && turnId !== (record.turnId ?? envelope.turnId)) {
      turnId = record.turnId ?? envelope.turnId;
      translator.finish();
      translator = createStreamTranslator();
      calls.clear();
    }

    for (const event of translator.push(envelope)) {
      if (event.type === "tool_use") {
        if (event.name === "todo_write") calls.set(event.toolCallId, { name: event.name, input: event.input });
      } else if (event.type === "tool_result") {
        activity = taskActivityAfter(activity, event, calls.get(event.toolCallId));
        calls.delete(event.toolCallId);
      } else if (event.type === "subagent") {
        activity = taskActivityAfter(activity, event);
      }
    }
  }

  translator.finish();
  if (!activity?.members) return activity;
  const members = new Map(activity.members);
  for (const [id, member] of members) members.set(id, { ...member, historical: true });
  return { ...activity, members };
}
