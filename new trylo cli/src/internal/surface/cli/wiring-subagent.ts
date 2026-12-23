import type { Message } from "../../contract/execution.js";
import type { PermissionPort } from "../../ports/permission.js";
import type { ProviderMessage, ProviderPort } from "../../ports/provider.js";
import type { ToolPort, ToolSandbox } from "../../ports/tools.js";
import { toolListMessage } from "../../loop/request.js";
import {
  createSubagentControlTool,
  createSubagentToolPort,
  mountSubagentTool,
  SubagentRuntime,
  type SubagentRuntimeOptions,
} from "../../subagent/index.js";
import type { SubagentRole } from "../../subagent/role.js";
import { narrowTeamTools, type SubagentTeam } from "../../subagent/team.js";
import { NO_LEARNING_PROFILE } from "./wiring-catalog.js";
import type { PermissionGrantCache } from "../../loop/permission-grants.js";
import type { LoopPorts } from "../../loop/runner.js";
import type { IterationBudget } from "../../domain/iteration.js";
import { createTodoTools } from "../../adapters/tools/todo/index.js";
import { scopeToolCalls } from "../../subagent/scoped-tool-calls.js";
import type { ProcessSessionRegistry } from "../../adapters/process-session/session-registry.js";
import { createSubagentTaskResources } from "./subagent-task-resources.js";
import { parentActionApproval } from "./subagent-approval-wiring.js";
import { observeOptional } from "../../subagent/optional-observer.js";

/**
 * Everything `--subagent` turns on, in one place (WP22).
 *
 * This used to live inline in `wiring.ts` and pushed that file past the size
 * the gate allows. It is split out rather than the limit being raised, because
 * what it does is a distinct job: there is one runtime, one governance, one
 * journal attribution, and two ways for the model to reach a subagent —
 * `delegate_subagent` (spawn and wait in one blocking call) and the C43 control
 * tools (`spawn_agent` and friends, where the model decides when to look).
 * Both go through the same runtime on purpose; the two ports only differ in
 * what the model is allowed to do while the agent is alive.
 */

export type SubagentPortsInput = {
  readonly modelMigration?: string;
  readonly onChildRequestDispatched?: import("../../subagent/request-dispatched.js").ChildRequestObservation;
  readonly onMemberCollaborationReport?: import("../../protocol/member-collaboration-report.js").MemberCollaborationReportObserver;
  readonly memberConfigurations?: import("../../subagent/member-configuration.js").SubagentMemberConfigurationPort;
  readonly teamProfileId?: string;
  readonly routing?: import("../../ports/subagent-routing.js").SubagentRoutingPort;
  readonly collaboration?: import("../../subagent/collaboration.js").SubagentCollaborationPort;
  readonly onCollaborationFailure?: (phase: import("../../subagent/collaboration.js").CollaborationObserverPhase) => void;
  readonly checkpoints?: import("../../subagent/checkpoint.js").SubagentCheckpointPort;
  readonly sessionId?: string;
  readonly sessions?: ProcessSessionRegistry;
  readonly team?: SubagentTeam;
  /** The parent's tool port, before subagents are added to it. */
  readonly parentTools: ToolPort;
  /** The unbounded workspace tools: what a subagent may be narrowed down from. */
  readonly workspaceTools: ToolPort;
  /** The provider subagents run on. The fixture variant is chosen by the caller. */
  readonly childProvider: ProviderPort;
  readonly childBudget?: IterationBudget;
  /** Usually shared; the fixture-subagent parent uses a different script. */
  readonly parentProvider?: ProviderPort;
  readonly model: string | undefined;
  readonly permission: PermissionPort;
  readonly grants?: PermissionGrantCache | undefined;
  readonly execPolicy?: LoopPorts["execPolicy"];
  readonly sandbox?: ToolSandbox;
  /** The parent's conversation, for `fork_context` (L29) and WP14's skill fork. */
  readonly callerMessages: ReadonlyArray<Message> | undefined;
  readonly onEvent?: SubagentRuntimeOptions["onEvent"];
  readonly governance?: SubagentRuntimeOptions["governance"];
  readonly idGenerator?: SubagentRuntimeOptions["idGenerator"];
  /** Roles (C44/L27). Absent or empty means no `agent_type` is offered. */
  readonly roles?: ReadonlyArray<SubagentRole>;
};

export type SubagentPorts = {
  readonly runtime: SubagentRuntime;
  /** Parent requests refresh the context snapshot; child requests never do. */
  readonly provider: ProviderPort;
  /** WP14's late-bound skill fork exit: it must be the tool port itself. */
  readonly toolPort: ToolPort;
  /** Raw control-tool port (sessions registry) for host-initiated tasks such as the Ultra explorer. */
  readonly controlTool: ToolPort;
  /** What the loop should run with. */
  readonly tools: ToolPort;
};

export function buildSubagentPorts(input: SubagentPortsInput): SubagentPorts {
  let parentMessages: ReadonlyArray<ProviderMessage> | undefined = input.callerMessages;
  const parentProvider = input.parentProvider ?? input.childProvider;
  const provider: ProviderPort = {
    ...(parentProvider.inputBindingDigest === undefined ? {} : { inputBindingDigest: request => parentProvider.inputBindingDigest!(request) }),
    ...(parentProvider.continuation === undefined ? {} : { continuation: parentProvider.continuation }),
    // Keep the parent's prepared snapshot inside the loop's existing context gate.
    // This wrapper observes dispatch; it must not prepare or append context in stream.
    ...(parentProvider.prepareRequest === undefined ? {} : {
      prepareRequest: (request, signal) => parentProvider.prepareRequest!(request, signal),
    }),

    async *stream(request, signal) {
      const advertised = new Set(request.tools.map(tool => tool.name));
      const parentToolList = toolListMessage({ ...tools,
        snapshot: () => tools.snapshot().filter(tool => advertised.has(tool.name)) });

      // This list is generated by the loop, not conversation history. The
      // child loop injects its own list after its tool boundary is applied.
      parentMessages = request.messages.filter(message =>
        message.role !== "system" || message.content !== parentToolList?.content);
      yield* parentProvider.stream(request, signal);
    },
  };
  const runtime = new SubagentRuntime({
    tools: input.workspaceTools,
    ...(input.onEvent === undefined ? {} : { onEvent: input.onEvent }),
    ...(input.governance === undefined ? {} : { governance: input.governance }),
    ...(input.idGenerator === undefined ? {} : { idGenerator: input.idGenerator }),
  });

  // Without the run's model the child hits the engine's `"default"` → model_not_found.
  const shared = {
    runtime,
    ...(input.routing === undefined ? {} : { routing: input.routing }),
    provider: input.childProvider,
    ...(input.childBudget === undefined ? {} : { childBudget: input.childBudget }),
    ...(input.callerMessages === undefined ? {} : { callerMessages: input.callerMessages }),
    model: input.model,
    permission: input.permission,
    grants: input.grants,
    ...(input.execPolicy === undefined ? {} : { execPolicy: input.execPolicy }),
    ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
    profile: NO_LEARNING_PROFILE,
  };
  // Parent decisions may change after wiring, before a later dispatch. Each
  // child freezes the current allowance; existing children never gain tools.
  const mediatedApproval = input.team !== undefined && input.permission.supportsMemberApproval === true
    ? parentActionApproval(input.permission, input.grants) : undefined;
  const allowedTools = (allowParentRequest = false): ReadonlyArray<string> => {
    const available = new Set(input.workspaceTools.snapshot().map(binding => binding.name));
    const approved = new Set(input.grants?.entries().filter(grant => grant.decision === "approved").map(grant => grant.name));
    return input.parentTools.snapshot().filter(binding => available.has(binding.name)
      && !input.grants?.isDenied(binding.name) && !input.permission.isDenied?.(binding.name)
      && (!binding.needsApproval || approved.has(binding.name) || input.permission.inheritance?.canUseTool(binding.name) === true
        || allowParentRequest)).map(binding => binding.name);
  };

  // Team tasks must carry a frozen member identity through controlTools. The
  // late-bound skill-fork exit uses this same port, so it cannot bypass the roster.
  const delegateTool: ToolPort = input.team === undefined ? createSubagentToolPort({
    ...shared,
    defaultAllowedTools: () => allowedTools(),
  }) : {
    snapshot: () => [],
    execute: async () => ({ outcome: "error", code: "team_member_identity_required",
      message: "Frozen teams require spawn_agent with a roster member; anonymous delegation and skill forks are unavailable" }),
    cancel: async () => {},
  };

  const controlTools = createSubagentControlTool({
    ...shared,
    ...(input.onChildRequestDispatched === undefined ? {} : {
      onChildRequestDispatched: async (observation: import("../../subagent/request-dispatched.js").ChildRequestDispatch) => {
        const observed = await observeOptional(() => input.onChildRequestDispatched!(observation));
        if (observed.kind !== "value") {
          if (observed.kind === "failed") input.onEvent?.("observation", { component: "child_request_observer", status: "failed",
            taskId: observation.taskId, subagentId: observation.agentId }, observation.rootAttemptId);
          return; // A failed/late optional observer cannot change execution or invent provision.
        }

        for (const payload of observed.value ?? []) input.onEvent?.("observation", payload, observation.rootAttemptId);
      },
    }),
    ...(input.onMemberCollaborationReport === undefined ? {} : { onMemberCollaborationReport: input.onMemberCollaborationReport }),
    ...(input.memberConfigurations === undefined ? {} : { memberConfigurations: input.memberConfigurations }),
    ...(input.teamProfileId === undefined ? {} : { teamProfileId: input.teamProfileId }),
    ...(input.collaboration === undefined ? {} : { collaboration: input.collaboration }),
    ...(input.onCollaborationFailure === undefined ? {} : { onCollaborationFailure: input.onCollaborationFailure }),
    ...(input.checkpoints === undefined ? {} : { checkpoints: input.checkpoints }),
    ...(input.modelMigration === undefined ? {} : { modelMigration: input.modelMigration }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    createLocalTools: createTodoTools,
    ...(input.sessions === undefined ? {} : { taskResources: createSubagentTaskResources(input.sessions) }),
    allowedTools: () => allowedTools(mediatedApproval !== undefined),
    ...(mediatedApproval === undefined ? {} : { parentApproval: mediatedApproval }),
    parentMessages: () => parentMessages,
    ...(input.roles === undefined ? {} : { roles: input.roles }),
    ...(input.team === undefined ? {} : { team: narrowTeamTools(input.team, input.workspaceTools.snapshot()) }),
  });
  const tools = mountSubagentTool(scopeToolCalls(input.parentTools, "parent"), delegateTool, controlTools);

  return {
    runtime,
    provider,
    toolPort: delegateTool,
    controlTool: controlTools,
    tools,
  };
}
