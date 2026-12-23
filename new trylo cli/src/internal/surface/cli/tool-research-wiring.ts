import type { CliContext } from "./context.js";
import type { RunCommandOptions } from "./args.js";
import type { ToolPipelineServices, ToolPlanningSupplement } from "../../learning/agent/subsystems/tool/runtime/pipeline-services.js";
import { projectToolEvidenceRequest } from "../../integration/central-learning/runtime-tool-evidence.js";
import { createToolAcquisitionService } from "../../learning/agent/subsystems/tool/adapters/acquisition/search-service.js";
import { createToolResearchService } from "../../learning/agent/subsystems/tool/adapters/acquisition/research-service.js";
import { toolLearningContextFor, toolLearningLookupFor } from "./tool-learning-context.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { createRuntimeSessionMaterials, type RuntimeSessionMaterialsOptions } from "./central-runtime-materials-session.js";
import type { RuntimeToolTaskInputAnchor } from "./central-runtime-task-file-inputs.js";

export type ToolResearchSourceAccess = Pick<ReturnType<typeof createRuntimeSessionMaterials>, "readTaskFileInputs">
  & Pick<RuntimeSessionMaterialsOptions, "enabled"> & Pick<ToolPlanningSupplement, "projectEvidenceRequest">;

export function createToolResearchSourceAccess(options: RuntimeSessionMaterialsOptions): ToolResearchSourceAccess {
  let anchorHash: string | undefined, materials = createRuntimeSessionMaterials(options);
  return { enabled: options.enabled,
    projectEvidenceRequest: request => options.enabled() ? projectToolEvidenceRequest(request, options.ctx.cwd, options.secrets ?? []) : undefined,
    readTaskFileInputs(anchor: RuntimeToolTaskInputAnchor, signal: AbortSignal) {
      const hash = contentHashOf(anchor);
      // Reuse the immutable prefixes for this plan. A new turn can append to an
      // earlier session and needs its own snapshot.
      if (anchorHash !== undefined && anchorHash !== hash) materials = createRuntimeSessionMaterials(options);
      anchorHash = hash;
      return materials.readTaskFileInputs(anchor, signal);
    },
  };
}

/** Read-only investigation shared by ordinary learning and same-grant failure inquiries. */
export function toolResearchServices(ctx: CliContext, input: {
  readonly boardRoot: string; readonly scope: string; readonly run: RunCommandOptions; readonly sourceAccess?: ToolResearchSourceAccess;
}): Pick<ToolPipelineServices, "search" | "inspect" | "lookup" | "context"> {
  const acquisition = createToolAcquisitionService(), research = createToolResearchService();
  return {
    lookup: (query, plan, signal) => toolLearningLookupFor(ctx, input, plan, query, signal),
    inspect: (request, signal) => research.inspect(request, signal),
    async context(plan, signal) {
      const sources = await toolLearningContextFor(ctx, input, plan, signal);
      const projectEvidenceRequest = input.sourceAccess?.projectEvidenceRequest;
      const inventory = projectEvidenceRequest === undefined || plan.scope !== input.scope || signal.aborted
        ? sources : { ...sources, projectEvidenceRequest };
      const task = plan.opportunity?.task;
      if (task === undefined || task.turnId !== plan.trigger.runId || plan.scope !== input.scope
        || input.sourceAccess === undefined || signal.aborted || !input.sourceAccess.enabled()) return inventory;

      try {
        const observedInputs = await input.sourceAccess.readTaskFileInputs({ turnId: task.turnId, contentHash: task.contentHash, createdAt: plan.createdAt }, signal);
        return observedInputs.length === 0 ? inventory : { ...inventory, observedInputs };
      } catch {
        // The optional journal source may be offline; the same plan remains usable.
        if (!signal.aborted && input.sourceAccess.enabled()) ctx.stderr("tool learning: original task reads unavailable\n");
        return inventory;
      }
    },

    async search(capability, signal) {
      const found = await acquisition.search({ capability, signal });
      if (!found.ok) return { status: "failed", candidates: [], failures: [{ platform: "all", stage: "search", code: found.code }] };
      return { status: found.value.status, candidates: found.value.candidates.map(candidate => ({ platform: candidate.ref.platform,
        id: candidate.ref.id, sourceUrl: candidate.sourceUrl, licenseSpdx: candidate.licenseSpdx,
        ...(candidate.ref.version === undefined ? {} : { version: candidate.ref.version }) })),
        failures: found.value.failures.map(failure => ({ platform: failure.platform, stage: failure.stage, code: failure.code })) };
    },
  };
}
