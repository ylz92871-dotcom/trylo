import type { ContentEvidenceRecord, ContentKnownAnswer } from "../../learning/central/content/material-contract.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import { fields } from "../../validation/json-shape.js";
import { publicAnswerRef } from "./source.js";

/** The answer already points to this evidence record through supportRefs.
 * Keep its address, provenance and exact citations. Never collapse a similar
 * result, a different condition, free text or an unknown record shape. */
function publicClaim(record: ContentEvidenceRecord, answer: ContentKnownAnswer) {
  if (record.origin !== "model_proposal" || !record.ref.startsWith("content-answer:")
    || answer.answerId !== `content-recall-answer:${contentHashOf([record.runId, record.ref])}`
    || answer.artifactRefs.length || answer.conditions.length < 2
    || answer.conditions[1] !== "Domain model result; support and adequacy require semantic review.") return undefined;

  const label = /^Original public result (.+) from (content:[a-f0-9]{64}); consult original requirements\.$/u.exec(answer.question);
  if (!label || answer.requirement !== `Only the original requirements/support in ${label[2]}; no wider adequacy is certified.`
    || !label[1] || record.ref !== publicAnswerRef(record.runId, label[1], record.sequence)) return undefined;

  let item: unknown;
  try { item = JSON.parse(record.text); }
  catch { return undefined; }

  if (!fields(item, ["role", "result", "conditions", "sourceFactId", "processId", "citations"])
    || item.role !== "previous_domain_model_result_not_independent_verification"
    || item.sourceFactId !== record.runId || item.result !== answer.answer
    || item.conditions !== answer.conditions[0] || canonicalJson(item) !== record.text) return undefined;

  return { id: label[1], view: { origin: record.origin, answer: answer.answer,
    conditions: [item.conditions, ...answer.conditions.slice(2)], supportRefs: answer.supportRefs,
    citations: item.citations, processId: item.processId } };
}

type ShownClaim = NonNullable<ReturnType<typeof publicClaim>> & { runId: string; ref: string };

/** The saved process repeats every application, even when its answer was too
 * large for this turn. Link the binding to the visible result and leave the
 * original review intact. Never import another run's result by matching text. */
function processText(record: ContentEvidenceRecord, claims: readonly ShownClaim[]): string {
  if (record.origin !== "model_proposal" || record.ref !== `content-process:${contentHashOf(record.runId)}`) return record.text;
  let item: unknown;
  try { item = JSON.parse(record.text); }
  catch { return record.text; }

  if (!fields(item, ["role", "sourceFactId", "processId", "originalApplications", "preparations", "review", "remaining", "interpretation"])
    || item.role !== "previous_public_preparation_and_review_not_verified_rule" || item.sourceFactId !== record.runId
    || !Array.isArray(item.originalApplications) || !item.originalApplications.length || canonicalJson(item) !== record.text) return record.text;

  const { originalApplications, ...process } = item;
  const applicationBindings = [];
  for (const entry of originalApplications) {
    if (!fields(entry, ["id", "requirementRefs", "answerRefs", "binding", "result", "conditions", "citations"])) return record.text;
    const { id, requirementRefs, answerRefs, binding } = entry;
    const match = claims.find(row => row.runId === record.runId && row.id === id && row.view.processId === process.processId
      && row.view.answer === entry.result && row.view.conditions[0] === entry.conditions
      && canonicalJson(row.view.citations) === canonicalJson(entry.citations));
    if (match) applicationBindings.push({ id, requirementRefs, answerRefs, binding, resultRef: match.ref });
  }
  return canonicalJson({ ...process, applicationBindings, deferredApplications: originalApplications.length - applicationBindings.length });
}

// A self-addressed navigation index repeats the address of every public
// product, even ones never selected. Keep the original source coordinates,
// their integrity hashes and the address for the full product instead.
function indexText(record: ContentEvidenceRecord): string {
  if (record.origin !== "execution_result" || !record.ref.startsWith("content-recall-manifest:")
    || record.runId !== record.ref || record.ref !== `content-recall-manifest:${contentHashOf(record.text)}`) return record.text;
  let item: unknown;
  try { item = JSON.parse(record.text); }
  catch { return record.text; }

  if (!fields(item, ["role", "sourceFactId", "originalPacketId", "processId", "originalFullRef", "readWith",
    "originalRecords", "listedOriginalRecords", "unlistedOriginalRecords", "productRefs", "unlistedProductRefs",
    "originalRequirements", "interpretation"]) || item.role !== "bounded_public_product_recall_original_evidence_deferred"
    || item.sourceFactId !== item.originalFullRef || !Array.isArray(item.productRefs)
    || typeof item.unlistedProductRefs !== "number") return record.text;

  return canonicalJson({ role: item.role, originalFullRef: item.originalFullRef, readWith: item.readWith,
    listedOriginalRecords: item.listedOriginalRecords, unlistedOriginalRecords: item.unlistedOriginalRecords,
    originalRequirements: item.originalRequirements, productCount: item.productRefs.length + item.unlistedProductRefs });
}

/** Presentation only. Original pages, delivery bindings and the Board retain
 * the full record. Size checks and delivery use the same presentation. */
export function displayTaskEvidence(records: readonly ContentEvidenceRecord[], answers: readonly ContentKnownAnswer[]) {
  const byRef = new Map(records.map(record => [record.ref, record]));
  const inline = new Map<string, ShownClaim>();
  const shown = answers.map(answer => {
    const ref = answer.supportRefs[0];
    if (!ref) return answer;
    const source = byRef.get(ref);
    if (!source) return answer;
    const claim = publicClaim(source, answer);
    if (!claim) return answer;
    inline.set(source.ref, { ...claim, runId: source.runId, ref: source.ref });
    return claim.view;
  });
  const claims = [...inline.values()];
  const context = records.filter(row => !inline.has(row.ref))
    .map(record => ({ ref: record.ref, origin: record.origin,
      text: record.ref.startsWith("content-process:") ? processText(record, claims) : indexText(record) }));
  return { answers: shown, context };
}
