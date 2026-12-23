import { COORDINATION_OBSERVATIONS } from "../domain/coordination-observations.js";

export const COLLABORATION_ATTRIBUTION_GUIDANCE = `Distinguish competing explanations using actual evidence. For relevant positive expectedObservations prefer these IDs with their stated meaning:
${COORDINATION_OBSERVATIONS.map(item => item.id + " = " + item.check).join("\n")}
These are optional probes, not a closed list of causes. Missing data, refusal, cancellation, a changed model or a failed member alone cannot establish a capability gap. Keep unsupported results unknown.
Compare solo execution with disjoint parallel work, dependency-ordered handoffs or independent review under the same total resources. Check current owners, model capabilities, remaining budget, critical path, duplication, rework and independent acceptance. Counts of workers, messages and completions do not establish benefit.
A single sourced observation can suggest a scoped hypothesis, never certify a practice or change default scheduling. State when to try it and give a short reconsiderWhen with the exception or contrary evidence. Separate observed conditions from missing prerequisites; useScope binds to one authorized task, not every later task.
Check contrary outcomes before repeating a split. Distinguish downstream rejection from a merge that lost correct work. Keep one revision per owner and family; cite its current parent when correcting it. A PA claim cannot certify the final artifact.`;
