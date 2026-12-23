import { canonicalJson } from "../../learning/control/hash.js";
import { decodeToolCentralTaskText } from "../../learning/agent/subsystems/tool/domain/awareness/task-text.js";
import { acceptCentralToolResearch as acceptToolResearch, type CentralToolResearchOptions } from "../../learning/agent/subsystems/tool/runtime/central-research-intake.js";
import { readSessionContentAddress } from "../learning-content/sources/session-address.js";
import type { CentralResearchGroundingOptions, GroundedCentralResearch } from "./research-intake-common.js";
import { centralResearchSourcePage } from "./research-intake-episode-sources.js";

export type { CentralToolResearchOptions };

type Options = CentralToolResearchOptions & Pick<CentralResearchGroundingOptions, "readMaterials">;

/** Admit a typed original only through a fresh exact session-owner read. */
export async function acceptCentralToolResearch(options: Options, request: GroundedCentralResearch, signal: AbortSignal) {
  const { readMaterials } = options;
  const task = readMaterials === undefined || signal.aborted || !options.enabled() || request.domain !== "tool"
    ? undefined : await readOriginalTask({ ...options, readMaterials }, request, signal);
  return acceptToolResearch(options, request, signal, task);
}

async function readOriginalTask(options: Options & Required<Pick<Options, "readMaterials">>, request: GroundedCentralResearch, signal: AbortSignal) {
  const citations = new Set(request.intent.derivation?.citations.map(citation => citation.evidenceRef));
  const selected = request.materials.flatMap(material => {
    if (!citations.has(material.ref) || !request.operation.sourceRefs.includes(material.ref) || !request.sourceRefs.includes(material.ref)) return [];

    let page;
    try { page = centralResearchSourcePage(material, options.scope); }
    catch { return []; }

    if (page === undefined || page.owner !== "session" || page.origin !== "user_statement" || page.originalScope !== options.scope
      || page.originalSource !== undefined || page.start !== 0 || page.end !== page.totalChars) return [];

    const address = readSessionContentAddress(page.ref);
    if (address?.sessionId !== page.coordinate.runId || address.journalSequence !== page.coordinate.sequence) return [];

    const task = decodeToolCentralTaskText({ ref: material.ref, originalRef: page.originalRef, sessionId: page.coordinate.runId,
      journalSequence: page.coordinate.sequence, contentHash: page.sourceHash, text: page.text });
    return task === undefined ? [] : [{ task, material, address: page.ref }];
  });
  if (selected.length !== 1) return undefined;
  const source = selected[0]!;

  try {
    const originals = await options.readMaterials([source.address], 16_384, signal);
    return !signal.aborted && options.enabled() && originals.some(row => canonicalJson(row) === canonicalJson(source.material))
      ? source.task : undefined;
  } catch { return undefined; }
}
