import type { CliContext } from "./context.js";
import { fields, identity, text } from "../../validation/json-shape.js";
import { isCentralLearningAllowance } from "../../learning/control/coordination-parse.js";
import { createJournalSkillOpportunity } from "../../learning/agent/subsystems/skill/host/index.js";
import { skillLifecycleProjection } from "../../learning/agent/subsystems/skill/index.js";
import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";
import { createHermesSkillRuntime } from "./hermes-skill-runtime.js";
import { listSessions, sessionsDir } from "./session-paths.js";
import { workspaceIdentity } from "./wiring-catalog.js";
import { methodBoardRoot } from "./learning-sink.js";
import { resolveWorkspaceRoot } from "./run-workspace.js";
import { readCentralRuntimeWorkspaceIntent } from "./central-runtime-workspace-identity.js";
import { isCentralRuntimeConfiguration } from "./central-runtime-configuration.js";
import { recoverCentralSkillContentSource } from "./central-skill-content-resume.js";
import { prepareRun, isRunFailure } from "./run-command.js";
import { runOneTurn } from "./run-one-turn.js";
import { isTurnFailure } from "./host.js";
import { observeRunCancellation } from "./run-interrupt.js";
import { EXIT_CODES, type ExitCode } from "../../protocol/cli-stream.js";
import type { CentralLearningRunResult } from "../../integration/central-learning/host.js";
import { ensureCentralLearningBudget } from "../../integration/central-learning/budget.js";
import { createCentralAccountingFundingAtRoot } from "../../integration/learning-content/central-accounting-funding.js";
import { centralAccountingProvider } from "../../integration/learning-content/central-accounting-provider.js";
import { CENTRAL_DEFAULT_OUTPUT_TOKENS } from "../../learning/central/runtime/generation.js";
import { contentHashOf } from "../../learning/control/hash.js";

/** An explicit UI action becomes a normal PA task with the same source/content/
 * allocation/worker path. The legacy output-token learner is never called. */
export async function handleCentralSkill(ctx: CliContext, input: unknown): Promise<ExitCode> {
  const fail = (reason: string, code: ExitCode) => { ctx.stdout(`${JSON.stringify({ schemaVersion: 1, domain: "central",
    status: code === EXIT_CODES.CANCELLED ? "cancelled" : "failed", result: null, pending: [], reason })}\n`);
  return code; };

  if (!(fields(input, ["workspaceRoot", "sessionId", "learnRequest", "allowance"])
    || fields(input, ["workspaceRoot", "sessionId", "turnId", "learnRequest", "allowance"]))
    || !identity(input.workspaceRoot) || !identity(input.sessionId) || !text(input.learnRequest, 65536)
    || input.turnId !== undefined && !identity(input.turnId)
    || !isCentralLearningAllowance(input.allowance)) return fail("central_skill_input_invalid", EXIT_CODES.USAGE);

  const scope = resolveWorkspaceRoot(ctx, input.workspaceRoot);
  if (typeof scope !== "string") return fail("workspace_unavailable", scope.exitCode);

  const saved = readCentralRuntimeWorkspaceIntent(ctx, scope);
  if (!saved.ok) return fail(saved.reason, EXIT_CODES.CONFIG);
  if (saved.intent?.enabled === false) return fail("runtime_disabled", EXIT_CODES.CONFIG);

  // This coordination prompt is host-generated. Its referenced original user journal remains the learning source.
  const local = { ...ctx, cwd: scope, userSourceAvailable: false as const }, cancellation = observeRunCancellation(ctx);
  let scaffold: Awaited<ReturnType<typeof prepareRun>> | undefined;
  const results: CentralLearningRunResult[] = [];

  try {
    const source = await createJournalSkillOpportunity({ workspaceRoot: scope, workspaceId: workspaceIdentity(scope),
      sessions: () => listSessions(local, sessionsDir(ctx.homeDir, ctx.env)).filter(row => row.id === input.sessionId),
      ...(typeof input.turnId === "string" ? { source: { sessionId: input.sessionId, turnId: input.turnId } } : {}) })(cancellation.signal);
    if (source?.sessionId === undefined || source.turnId === undefined) return fail("hermes_skill_source_unavailable", EXIT_CODES.EXECUTION_FAILURE);

    const hermes = createHermesSkillRuntime(local);

    const reported = await hermes.reportTask({ sessionId: source.sessionId, turnId: source.turnId, selection: "explicit" },
      cancellation.signal).finally(() => hermes.close());

    if (reported === undefined) return fail("hermes_skill_source_issue_missing",
      cancellation.signal.aborted ? EXIT_CODES.CANCELLED : EXIT_CODES.EXECUTION_FAILURE);
    if (!reported.ok) return fail(reported.reason, EXIT_CODES.CONFIG);

    const issue = reported.issue;
    const sink = { stdout: () => {}, stderr: ctx.stderr };
    const systemPrompt = ["用户要求从指定的已保存任务学习 Hermes 技能。只处理这个来源，用户消息是本次学习要求。",
      `issueId=${issue.issueId}; sessionId=${source.sessionId}; turnId=${source.turnId}`,
      "先用collaboration_inspect的issueId核对来源。已聚焦的议题用central_learning的begin_content读取当前阶段。尚未聚焦的议题用collaboration_decide的focused_learning聚焦。",
      "遇到paged_response，用central_learning的read_response、responseRef、start续读。start取上页nextStart，读到null后拼接各页text还原JSON。",
      '通过central_learning提交，domain为"skill"，stageRef和inputHash取当前阶段的stageRef和request.inputHash。apply_known接收applicationJson，residual_review接收reviewJson，两者均为JSON字符串。',
      '引用存档任务的records.text。确需补原文时，用central_learning的read_material，domain填"skill"，stageRef和evidenceRef取当前阶段原值。当前协调指令不构成任务证据。依据已读正文提交阶段结果。',
      "read_material只在返回next时切换到next的阶段和哈希。若返回source_catalog或already_in_stage，继续提交当前阶段，引用原records。",
      "若begin_content已返回residual_review，直接续审这个已保存阶段。没有符合要求的旧答时，applications可为空。",
      "preparations.sourceRefs只填当前packet.records中的ref，或填空数组；retrieval.missingRefs中的地址用于补读。residual_review的comparisons可为空；每条比较须有citations，covered只用于已有应用结果、且对应评估为answered的关系。",
      "若内容建议结束或回普通处理，重新inspect并通过collaboration_decide明确记录resolved或ordinary_execution；不得仅返回文字后留下focused工作。",
      "若仍有值得学习的残余，宿主将统一拨款并运行原Hermes review。保留原pending审批，不自动批准；结果已知/无新题时据实停止。"].join("\n");

    // The original PA decision and staged-content tools are sufficient here.
    // Keep host guidance in the system prompt and the user's words in the journal.
    scaffold = await prepareRun(local, { options: { message: [], readStdin: false, learning: "agent",
      centralLearning: input.allowance, toolSelection: ["collaboration_inspect", "collaboration_decide", "central_learning"], systemPrompt },
    sink, permissionMode: "non_interactive" });

    if (isRunFailure(scaffold)) return fail(scaffold.message, scaffold.exitCode);
    if (scaffold.centralLearning === undefined) return fail("collect_disabled", EXIT_CODES.CONFIG);

    const boardRoot = methodBoardRoot(ctx.homeDir, ctx.env), budgetScope = scaffold.workspaceRoot;
    const rootRef = scaffold.workspaceIdentity?.rootRef;
    const enabled = () => !cancellation.signal.aborted;
    const now = () => new Date(ctx.now()).toISOString();
    const ready = await ensureCentralLearningBudget({ boardRoot, scope: budgetScope, allowance: input.allowance, now, enabled,
      ...(rootRef === undefined ? {} : { rootRef }), authorizationRef: rootRef?.authorizationRef
        ?? `central-run-authorization:${contentHashOf({ scope: budgetScope, allowance: input.allowance })}` });
    if (!ready.ok) return fail(ready.reason, cancellation.signal.aborted ? EXIT_CODES.CANCELLED : EXIT_CODES.CONFIG);

    const funding = createCentralAccountingFundingAtRoot({ boardRoot, scope: budgetScope, budgetId: ready.rootRef.budgetId, now, enabled,
      owner: { kind: "central_deliberation", ownerId: `central-skill-coordination:${contentHashOf([budgetScope, scaffold.sessionId])}` } });
    let accountingRefusal: string | undefined;
    let dispatchBeforeLocalLimit: Extract<CentralLearningRunResult, { status: "dispatched" }> | undefined;
    const guardProvider = centralAccountingProvider({ funding, allowance: input.allowance, maxOutputTokens: CENTRAL_DEFAULT_OUTPUT_TOKENS,
      newId: () => ctx.newId("central-skill-coordination-call"), onAdmission() {
        accountingRefusal = undefined;
        dispatchBeforeLocalLimit = undefined;
      }, onRefusal(reason, boundary) {
        accountingRefusal = reason;
        const last = results.at(-1);
        dispatchBeforeLocalLimit = boundary === "local_admission" && last?.status === "dispatched"
          && (reason === "learning_budget_exhausted" || reason === "central_coordination_prompt_capacity") ? last : undefined;
      } });

    const contentSource = await recoverCentralSkillContentSource(local, { boardRoot, scope: budgetScope,
      budgetId: ready.rootRef.budgetId, issueId: issue.issueId, workspaceId: scaffold.workspaceId, learnRequest: input.learnRequest }, cancellation.signal);
    const savedConfiguration = saved.intent?.configuration;
    const nativeMaxOutputTokens = isCentralRuntimeConfiguration(savedConfiguration) && savedConfiguration.providerId === scaffold.providerId
      && savedConfiguration.model === scaffold.model && savedConfiguration.endpointHash === contentHashOf(scaffold.endpoint)
      ? savedConfiguration.generationLimits?.defaultMaxOutputTokens ?? CENTRAL_DEFAULT_OUTPUT_TOKENS : CENTRAL_DEFAULT_OUTPUT_TOKENS;
    const outcome = await runOneTurn(local, { ...scaffold, centralLearningOnlyIssueId: issue.issueId,
      centralSkillCoordination: { rootRef: ready.rootRef, guardProvider, nativeMaxOutputTokens, ...(contentSource === undefined ? {} : { contentSource }) },
      onCentralLearningResult: result => results.push(result) }, input.learnRequest,
      sink, "non_interactive", {}, cancellation.signal);
    // A failed coordination turn can follow a successfully created original
    // pending proposal. Preserve that locator instead of returning an empty
    // result that makes the existing review item disappear from this action.
    const coordinationFailure = isTurnFailure(outcome) ? outcome.message : undefined;
    const result = [...results].reverse().find(row => row.status === "dispatched") ?? results.at(-1) ?? null;
    const after = await createBoardReader(boardRoot).load();
    if (!after.ok) return fail(after.reason, EXIT_CODES.CONFIG);

    const latest = after.state.learningIssues?.find(row => row.issueId === issue.issueId);
    const job = after.state.jobs.find(row => row.jobId === latest?.jobId);
    const grant = after.state.centralLearningGrants?.find(row => row.grantId === latest?.grantId);
    const approved = new Set((skillLifecycleProjection(after.state, scope, issue.issueId)?.records ?? [])
      .flatMap(row => row.kind === "native_approved" && typeof row.pendingRef === "string" ? [row.pendingRef] : []));
    const locators = (job?.coordination?.resultRefs ?? []).filter(ref => ref.startsWith("hermes-pending:skills:"));
    const pendingRefs = locators.filter(ref => !approved.has(ref));
    const pending = pendingRefs.map(ref => ({ subsystem: "skills" as const, id: ref.slice("hermes-pending:skills:".length) }));
    const work = result?.status === "dispatched" && result.result.ok && result.result.status === "completed" ? result.result : undefined;
    const workResult = work?.result;
    const completedNativeWork = result?.status === "dispatched" && work !== undefined && workResult?.kind === "completed"
      && result.input.issueId === issue.issueId && result.input.offer.owner.plane === "agent" && result.input.offer.owner.domain === "skill"
      && result.observation.outcome === "qualified" && work.grantId === result.input.grantId
      && job?.state === "succeeded" && job.domain === "skill" && job.scope === budgetScope && job.jobId === work.jobId
      && job.coordination?.issueId === issue.issueId && job.coordination.grantId === work.grantId
      && grant !== undefined && grant.grantId === work.grantId && grant.jobId === job.jobId
      && grant.issueId === issue.issueId && grant.status === "closed" && grant.budgetId === ready.rootRef.budgetId
      && pendingRefs.some(ref => result.observation.resultRefs.includes(ref) && workResult.resultRefs.includes(ref));
    const localLimitExit = accountingRefusal === "learning_budget_exhausted" ? EXIT_CODES.TEMPORARY : EXIT_CODES.EXECUTION_FAILURE;
    const completedDispatch = completedNativeWork && result === dispatchBeforeLocalLimit && result === results.at(-1)
      && !isTurnFailure(outcome) && outcome.exitCode === localLimitExit && !cancellation.signal.aborted;
    const noInvestment = latest?.decision.kind === "resolved" || latest?.decision.kind === "ordinary_execution";
    const status = cancellation.signal.aborted ? "cancelled" : job?.state === "failed" || outcome.exitCode !== EXIT_CODES.OK && !completedDispatch ? "failed"
      : job?.state === "succeeded" || pending.length > 0 || noInvestment ? "completed" : "waiting";
    const reason = completedDispatch ? "central_skill_coordination_report_not_sent" : accountingRefusal ?? coordinationFailure
      ?? (status === "failed" && outcome.exitCode !== EXIT_CODES.OK ? "central_coordination_task_failed"
      : noInvestment && pending.length === 0 ? "central_learning_no_new_investment"
        : locators.length > 0 && pending.length === 0 ? "central_skill_already_applied" : undefined);

    ctx.stdout(`${JSON.stringify({ schemaVersion: 1, domain: "central", status, result, pending,
      ...(completedDispatch ? { coordinationReport: { status: "not_sent", reason: accountingRefusal } } : {}),
      ...(reason === undefined ? {} : { reason }) })}\n`);

    return status === "failed" ? EXIT_CODES.EXECUTION_FAILURE : status === "cancelled" ? EXIT_CODES.CANCELLED : EXIT_CODES.OK;
  } catch (error) {
    return fail(error instanceof Error ? error.message : "central_skill_unavailable", cancellation.signal.aborted ? EXIT_CODES.CANCELLED : EXIT_CODES.EXECUTION_FAILURE);
  } finally {
    cancellation.close();
    if (scaffold !== undefined && !isRunFailure(scaffold)) await scaffold.close();
  }
}
