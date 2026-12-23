import path from "node:path";
import { EXIT_CODES } from "../../protocol/cli-stream.js";
import type { WorkflowTask } from "../../learning/domains/workflow/trace-contracts.js";
import { parseWorkflowTask } from "../../learning/domains/workflow/trace-parse.js";
import type { CliContext } from "./context.js";
import { fail, type RunFailure } from "./run-failure.js";

/** Both entry points validate the same snapshot, before a workflow can be adopted. */
export function readWorkflowTaskFile(ctx: CliContext, file: string): WorkflowTask | RunFailure {
  const reject = (message: string) => fail(EXIT_CODES.CONFIG, message, "check the workflow task JSON file and its applicability conditions");
  const raw = ctx.readFile(path.resolve(ctx.cwd, file));
  if (raw === undefined) return reject("workflow task context is unreadable");

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return reject("invalid_task_json: workflow task context must be valid JSON");
  }
  const task = parseWorkflowTask(value);
  return task.ok ? task.value : reject(task.code + ": " + task.message);
}
