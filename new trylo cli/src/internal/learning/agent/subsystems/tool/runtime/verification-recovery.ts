import { createBoardReader, withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import type { BoardState } from "../../../../control/state.js";
import { contentHashOf } from "../../../../control/hash.js";
import { decodeToolEvolutionVerification, isDigest, isIsoTime, verificationBinds } from "../domain/evolution/artifact.js";
import { TOOL_EVOLUTION_MAX_ATTEMPTS, type ToolEvolutionCandidate, type ToolEvolutionRequest } from "../domain/evolution/contracts.js";
import { committedToolRecipeForResult } from "../domain/evolution/frozen-construction.js";
import { toolLearningFundingClaimBelongsTo, toolLearningFundingIdentity } from "../domain/evolution/funding-identity.js";
import { isJsonValue, keysAre, parseToolEvolutionCandidate, recordOf, textOf } from "../domain/evolution/parse.js";
import { resultVersionId } from "../domain/evolution/pipeline.js";
import type { ToolEvolutionVerification, ToolEvolutionVerifier } from "../domain/evolution/verification.js";
import { createToolEvolutionArchive, type ToolJobAdmission } from "./evolution-archive.js";
import { candidateFromBoard } from "./evolution-reader.js";
import { acceptToolEvolutionCandidate, type UnverifiedToolGeneration } from "./evolution-runtime.js";
import { assetAvailable, pipelineFailure, savePipelineAsset, type PipelineFailure } from "./pipeline-assets.js";
import { planForJob, resultForJob } from "./pipeline-records.js";
import { toolFundingGrantMatches } from "./tool-funding-grant.js";

type Selection = { readonly boardRoot: string; readonly scope: string; readonly centralScope: string; readonly jobId: string };
type Capture = { readonly boardRoot: string; readonly admission: ToolJobAdmission; readonly grantId: string;
  readonly claimId: string; readonly priorReservations: readonly string[] };
type Draft = { readonly type: "tool_unverified_generation"; readonly schemaVersion: 1; readonly jobId: string;
  readonly attempt: number; readonly generationAttempt: number; readonly grantId: string; readonly reservationId: string;
  readonly requestHash: string; readonly candidateHash: string; readonly candidate: ToolEvolutionCandidate; readonly generatedAt: string };
type Prepared = { readonly ok: true; readonly draft: Draft; readonly request: ToolEvolutionRequest; readonly draftRef: string;
  readonly sourceResultHash: string };

const draftVersion = (jobId: string, attempt: number) => `tool-unverified-generation:${contentHashOf({ jobId, attempt })}`;
const rejectionVersion = (draftRef: string) => `tool-verification-rejection:${contentHashOf(draftRef)}`;
const lost = () => pipelineFailure("verification_checkpoint_unavailable", "The original generated source or its job binding is unavailable");

/** Record normalized source as Tool workflow data while the original worker
 * still owns this attempt. There is no package or executable approval. */
export async function retainUnverifiedToolGeneration(options: Capture, input: UnverifiedToolGeneration, signal: AbortSignal) {
  const saved = await withBoardWriter(options.boardRoot, async store => {
    const loaded = await store.load();
    if (!loaded.ok) return pipelineFailure(loaded.reason, loaded.detail);

    const { jobId, attempt } = options.admission, { state } = loaded;
    const job = state.jobs.find(row => row.jobId === jobId);
    const plan = planForJob(state, jobId);
    const grant = state.centralLearningGrants?.find(row => row.grantId === options.grantId);
    const newReservations = grant?.reservations.filter(row => row.claimId === options.claimId
      && !options.priorReservations.includes(row.reservationId)) ?? [];
    const reservation = newReservations.at(-1);
    if (signal.aborted || job?.state !== "running" || job.attempt !== attempt || plan === undefined || plan.scope !== input.request.scope
      || job.scope !== plan.scope || plan.capability !== input.request.capability || input.request.requestId !== `${jobId}:${attempt}`
      || grant?.budgetId === undefined || !toolFundingGrantMatches(state, plan, grant)
      || grant.claim?.claimId !== options.claimId || !toolLearningFundingClaimBelongsTo(plan, jobId, attempt, options.claimId)
      || reservation?.usage === undefined || newReservations.some(row => row.state !== "settled")) return lost();

    const draft: Draft = { type: "tool_unverified_generation", schemaVersion: 1, jobId, attempt, generationAttempt: input.generationAttempt,
      grantId: grant.grantId, reservationId: reservation.reservationId, requestHash: contentHashOf(input.request),
      candidateHash: contentHashOf(input.candidate), candidate: input.candidate, generatedAt: input.generatedAt };
    return savePipelineAsset(store, { versionId: draftVersion(jobId, attempt), kind: "workflow", scope: plan.scope, source: "inferred",
      issuedAt: draft.generatedAt, content: draft, observations: [reservation.reservationId] });
  });
  return "reason" in saved ? pipelineFailure(saved.reason, saved.detail) : saved;
}

function decodeDraft(raw: unknown): Draft | undefined {
  if (!recordOf(raw) || !keysAre(raw, ["type", "schemaVersion", "jobId", "attempt", "generationAttempt", "grantId", "reservationId",
    "requestHash", "candidateHash", "candidate", "generatedAt"]) || raw.type !== "tool_unverified_generation" || raw.schemaVersion !== 1
    || !textOf(raw.jobId, 160) || !textOf(raw.grantId, 256) || !textOf(raw.reservationId, 256) || !isDigest(raw.requestHash)
    || !isDigest(raw.candidateHash) || !isIsoTime(raw.generatedAt) || !Number.isSafeInteger(raw.attempt) || typeof raw.attempt !== "number"
    || raw.attempt < 1 || typeof raw.generationAttempt !== "number" || !Number.isSafeInteger(raw.generationAttempt)
    || raw.generationAttempt < 1 || raw.generationAttempt > TOOL_EVOLUTION_MAX_ATTEMPTS || !isJsonValue(raw.candidate)) return undefined;

  const candidate = parseToolEvolutionCandidate(JSON.stringify(raw.candidate));
  if (!candidate.ok || contentHashOf(candidate.value) !== raw.candidateHash) return undefined;

  return { type: raw.type, schemaVersion: raw.schemaVersion, jobId: raw.jobId, attempt: raw.attempt, generationAttempt: raw.generationAttempt,
    grantId: raw.grantId, reservationId: raw.reservationId, requestHash: raw.requestHash, candidateHash: raw.candidateHash,
    candidate: candidate.value, generatedAt: raw.generatedAt };
}

function prepare(state: BoardState, options: Selection): Prepared | PipelineFailure | undefined {
  const job = state.jobs.find(row => row.jobId === options.jobId);
  if (job?.domain !== "tool" || job.scope !== options.scope || job.state !== "failed") return undefined;

  const draftRef = draftVersion(job.jobId, job.attempt), asset = state.assets.find(row => row.versionId === draftRef);
  if (asset === undefined) return undefined;

  const result = resultForJob(state, job.jobId, job.attempt), plan = planForJob(state, job.jobId);
  const draft = decodeDraft(asset.content);
  if (result?.outcome !== "failed" || result.code !== "verification_unavailable" || result.cleanupCode !== undefined
    || result.candidateVersionId !== undefined || result.generation?.verification !== undefined || plan?.scope !== options.scope
    || asset.kind !== "workflow" || asset.scope !== options.scope || asset.source !== "inferred" || !assetAvailable(state, asset)
    || draft?.jobId !== job.jobId || draft.attempt !== job.attempt || draft.generationAttempt !== result.generation?.attempts) return lost();

  const grant = state.centralLearningGrants?.find(row => row.grantId === toolLearningFundingIdentity(plan).grantId);
  const reservation = grant?.reservations.find(row => row.reservationId === draft.reservationId);
  if (grant?.budgetId === undefined || grant.grantId !== draft.grantId || grant.scope !== options.centralScope
    || !toolFundingGrantMatches(state, plan, grant) || grant.claim !== undefined || grant.reservations.some(row => row.state === "reserved")
    || reservation?.state !== "settled" || reservation.usage === undefined
    || !toolLearningFundingClaimBelongsTo(plan, job.jobId, job.attempt, reservation.claimId)) {
    return pipelineFailure("verification_checkpoint_in_flight", "Local verification needs the exact settled generation and no active learning claim");
  }

  const frozen = committedToolRecipeForResult(state, job, plan, result);
  if (!frozen.ok || frozen.selected === undefined) return lost();

  const request = { ...frozen.selected.recipe.request, requestId: `${job.jobId}:${job.attempt}` };
  if (contentHashOf(request) !== draft.requestHash) return lost();

  return { ok: true, draft, request, draftRef, sourceResultHash: contentHashOf(result) };
}

function exactRejection(draft: Draft, request: ToolEvolutionRequest, report: unknown) {
  const verification = decodeToolEvolutionVerification(report);
  return verification?.verdict === "fail" && verificationBinds(draft.candidate, request, verification)
    && verification.checks.some(row => row.outcome === "wrong_result" || row.outcome === "unexpected_error")
    && verification.checks.every(row => ["passed", "wrong_result", "unexpected_error"].includes(row.outcome)) ? verification : undefined;
}

function previousReview(state: BoardState, input: Prepared) {
  const rejection = state.assets.find(row => row.versionId === rejectionVersion(input.draftRef));
  if (rejection !== undefined) {
    const raw = rejection.content;
    return rejection.kind === "workflow" && rejection.scope === input.request.scope && rejection.source === "inferred"
      && assetAvailable(state, rejection) && recordOf(raw) && keysAre(raw, ["type", "schemaVersion", "draftRef", "sourceResultHash", "verification"])
      && raw.type === "tool_local_verification_rejection" && raw.schemaVersion === 1 && raw.draftRef === input.draftRef
      && raw.sourceResultHash === input.sourceResultHash && exactRejection(input.draft, input.request, raw.verification) !== undefined
      ? pipelineFailure("sample_checks_failed", "The retained source already failed the exact independent checks")
      : lost();
  }

  const matches = state.assets.flatMap(asset => {
    if (asset.kind !== "tool_package" || asset.scope !== input.request.scope || !recordOf(asset.content)
      || asset.content.type !== "tool_evolution_candidate" || asset.content.generatedAt !== input.draft.generatedAt
      || !recordOf(asset.content.request) || !recordOf(asset.content.candidate)
      || contentHashOf(asset.content.request) !== input.draft.requestHash || contentHashOf(asset.content.candidate) !== input.draft.candidateHash) return [];

    return [candidateFromBoard(state, asset.versionId)];
  });
  if (matches.length > 1) return lost();

  const match = matches[0];
  return match === undefined ? undefined : match.ok ? { ok: true as const, versionId: match.versionId } : match;
}

/** The existing exact-job manual command can verify a retained source without
 * opening a provider or making another claim. The paid failure stays intact. */
export async function verifyRetainedToolGeneration(options: Selection, verifier: () => ToolEvolutionVerifier, signal: AbortSignal) {
  const loaded = await createBoardReader(options.boardRoot).load();
  if (!loaded.ok) return pipelineFailure(loaded.reason, loaded.detail);

  const input = prepare(loaded.state, options);
  if (input === undefined || !input.ok) return input;

  if (signal.aborted) return pipelineFailure("cancelled", "Local verification was cancelled");

  const prior = previousReview(loaded.state, input);
  if (prior !== undefined) return prior;

  const recheck = (state: BoardState) => {
    if (signal.aborted) return pipelineFailure("cancelled", "Local verification was cancelled");

    const current = prepare(state, options);
    return current?.ok && current.sourceResultHash === input.sourceResultHash && contentHashOf(current.draft) === contentHashOf(input.draft)
      ? current : lost();
  };
  let concurrentVersion: string | undefined;
  const archive = createToolEvolutionArchive(options.boardRoot, { checkAdmission(state, artifact) {
    const current = recheck(state);
    if (!current.ok) return current;

    if (contentHashOf(artifact.request) !== input.draft.requestHash || contentHashOf(artifact.candidate) !== input.draft.candidateHash
      || artifact.generatedAt !== input.draft.generatedAt) return lost();

    const review = previousReview(state, input);
    if (review === undefined || !review.ok) return review;

    concurrentVersion = review.versionId;
    return pipelineFailure("verification_already_qualified", "This retained source already has an exact verified version");
  } });
  const outcome = await acceptToolEvolutionCandidate({ verifier: { verify: (candidate, request, abort) => verifier().verify(candidate, request, abort) },
    archive, now: () => Date.parse(input.draft.generatedAt) },
    input.request, input.draft.candidate, signal, 1);
  if (outcome.kind === "candidate") return { ok: true as const, versionId: outcome.versionId };
  if (outcome.kind === "cancelled") return pipelineFailure("cancelled", "Local verification was cancelled");
  if (outcome.code === "verification_already_qualified" && concurrentVersion !== undefined) {
    return { ok: true as const, versionId: concurrentVersion };
  }

  const rejection = outcome.code === "sample_checks_failed" ? exactRejection(input.draft, input.request, outcome.verification) : undefined;
  if (rejection !== undefined) {
    const saved = await saveRejection(options, input, rejection, recheck);
    if (!saved.ok) return saved;
  }
  return pipelineFailure(outcome.code, outcome.message);
}

async function saveRejection(options: Selection, input: Prepared, verification: ToolEvolutionVerification,
  recheck: (state: BoardState) => Prepared | PipelineFailure) {
  const saved = await withBoardWriter(options.boardRoot, async store => {
    const loaded = await store.load();
    if (!loaded.ok) return pipelineFailure(loaded.reason, loaded.detail);

    const current = recheck(loaded.state);
    if (!current.ok) return current;

    const review = previousReview(loaded.state, input);
    if (review !== undefined) return review.ok ? lost() : review;

    return savePipelineAsset(store, { versionId: rejectionVersion(input.draftRef), kind: "workflow", scope: input.request.scope, source: "inferred",
      issuedAt: input.draft.generatedAt, observations: [input.draftRef, resultVersionId(input.draft.jobId, input.draft.attempt)],
      content: { type: "tool_local_verification_rejection", schemaVersion: 1, draftRef: input.draftRef, sourceResultHash: input.sourceResultHash, verification } });
  });
  return "reason" in saved ? pipelineFailure(saved.reason, saved.detail) : saved;
}
