import path from "node:path";
import type { CliContext } from "./context.js";
import { EXIT_CODES, type ExitCode } from "../../protocol/cli-stream.js";
import { workflowBoardRoot } from "./workflow-paths.js";
import { listWorkflowVersions, readWorkflowVersion, workflowFeedback } from "../../integration/workflow-learning/archive.js";
import { runWorkflowLearning } from "../../integration/workflow-learning/runtime.js";
import { handleWorkflowJobCommand, readWorkflowJobCommand } from "./commands-workflow-jobs.js";
import { workflowHistoryText, workflowInspectText, workflowVersionsText } from "./workflow-terminal-learning.js";
import { workflowJobsText } from "./workflow-terminal-jobs.js";
import { workflowTerminal } from "./workflow-terminal.js";
import { familyHelp } from "./usage.js";
import { handleWorkflowSessionLearning } from "./commands-workflow-session.js";
import { record } from "../../learning/domains/workflow/trace-parse.js";
import { notifyCommittedCentralRuntimeForSource } from "./central-runtime-notify.js";

export { workflowBoardRoot } from "./workflow-paths.js";

export async function handleWorkflowLearning(ctx: CliContext, args: readonly string[]): Promise<ExitCode> {
  const verb = args[0];
  const query = ["learned", "inspect", "feedback", "jobs", "job"].includes(verb ?? "");
  const json = query && args.at(-1) === "--json" && !args.includes("--");
  const argv = json ? args.slice(0, -1) : args;
  const target = argv[1];
  const terminal = query && !json && ctx.stdoutIsTty === true;
  try {
    let result;
    let display: string | undefined;

    if (["improvements", "improvement", "improve-work", "improve-user-feedback"].includes(verb ?? "")) {
      result = await (await import("./commands-workflow-improvement.js")).handleWorkflowImprovementCommand(ctx, argv);
    } else if (verb === "jobs" || verb === "job") {
      result = await readWorkflowJobCommand(ctx, argv);
      if (result.ok && terminal) display = workflowJobsText(ctx, result.value);
    } else if (["recover", "retry", "work"].includes(verb ?? "")) {
      result = await handleWorkflowJobCommand(ctx, argv);
    } else if (verb === "learn-session") {
      result = await handleWorkflowSessionLearning(ctx, argv);
    } else if (verb === "learn" && target !== undefined && argv.length === 2) {
      const raw = ctx.readFile(path.resolve(ctx.cwd, target));
      if (raw === undefined || raw.length > 1048576) throw new Error("learning request is unreadable or exceeds 1 MiB");
      const request: unknown = JSON.parse(raw);
      result = await runWorkflowLearning({ boardRoot: workflowBoardRoot(ctx), request, issuedAt: new Date(ctx.now()).toISOString() });
      if (result.ok) await notifyCommittedCentralRuntimeForSource(ctx, { workspaceRoot: ctx.cwd, reason: "workflow_learning_committed",
        sourceRefs: [result.value.versionId] });
    } else if (verb === "learned" && argv.length === 1) {
      result = await listWorkflowVersions(workflowBoardRoot(ctx));
      if (result.ok && terminal) display = workflowVersionsText(ctx, result.value);
    } else if (verb === "inspect" && target !== undefined && argv.length === 2) {
      result = await readWorkflowVersion(workflowBoardRoot(ctx), target);
      if (result.ok && terminal) display = workflowInspectText(ctx, target, result.value);
    } else if (verb === "feedback" && target !== undefined && argv.length === 2) {
      result = await workflowFeedback(workflowBoardRoot(ctx), target);
      if (result.ok && terminal) display = workflowHistoryText(ctx, target, result.value);
    } else {
      if (ctx.stderrIsTty === true && !json) {
        ctx.stderr(`${familyHelp("workflow")}\n`);
        return EXIT_CODES.USAGE;
      }
      ctx.stderr("trylo workflow learn <request.json> | learned | inspect <version> | feedback <version> | jobs | job <id> | recover <id> --attempt n | retry <id> --grant id --tokens n | work <id> [--prompt-file file] -- <provider flags> | learn-session <session> [--budget n] -- <provider flags>\n");
      return EXIT_CODES.USAGE;
    }

    if (terminal && !result.ok) {
      const view = workflowTerminal(ctx);
      view.line(`查询失败 · ${result.code}`, "danger");
      view.line(result.message, "muted");
      view.field("查看", verb === "job" || verb === "jobs" ? "trylo workflow jobs" : "trylo workflow learned");
      display = view.text();
    }
    ctx.stdout(display ?? `${JSON.stringify(result)}\n`);

    if (!result.ok) return result.code === "workflow_usage" ? EXIT_CODES.USAGE : EXIT_CODES.CONFIG;

    if (record(result.value) && (result.value.kind === "not_classified" || (record(result.value.outcome)
      && ["failed", "cancelled", "budget_exhausted"].includes(String(result.value.outcome.kind))))) return EXIT_CODES.EXECUTION_FAILURE;

    return EXIT_CODES.OK;
  } catch (error) {
    ctx.stderr(`workflow learning failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_CODES.CONFIG;
  }
}
