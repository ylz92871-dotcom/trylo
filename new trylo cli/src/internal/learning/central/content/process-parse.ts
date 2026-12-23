import { fields, list, text } from "../../../validation/json-shape.js";
import type { ContentPacket } from "./material-contract.js";
import type { ContentApplication, ContentCitation, ContentComparison, ContentKnowledge, ContentRelation,
  ContentResult, KnownApplicationDraft, RelationAssessment, ReportContentSubmissionDiagnostic, ResidualReviewDraft } from "./process-contract.js";

const statements = (value: unknown): value is string => text(value, 4096);
const identity = (value: unknown): value is string => text(value, 512) && !/[\u0000-\u001f]/.test(value);
const refs = (value: unknown): value is string[] => list(value, 0, 32) && value.every(identity) && new Set(value).size === value.length;

function citations(value: unknown): value is ContentCitation[] {
  return list(value, 1, 8) && value.every(row => fields(row, ["evidenceRef", "quote"])
    && identity(row.evidenceRef) && text(row.quote, 256));
}

function knowledge(value: unknown): value is ContentKnowledge {
  return fields(value, ["id", "statement", "conditions", "citations"]) && identity(value.id)
    && statements(value.statement) && statements(value.conditions) && citations(value.citations);
}

function application(value: unknown): value is ContentApplication {
  return fields(value, ["id", "requirementRefs", "answerRefs", "binding", "result", "conditions", "citations"])
    && identity(value.id) && refs(value.requirementRefs) && refs(value.answerRefs)
    && statements(value.binding) && statements(value.result) && statements(value.conditions) && citations(value.citations);
}

function relation(value: unknown): value is ContentRelation {
  return fields(value, ["id", "question", "whenRelevant", "expectedChange", "citations"]) && identity(value.id)
    && text(value.question, 600) && text(value.whenRelevant, 600) && text(value.expectedChange, 600) && citations(value.citations);
}

function known(value: unknown): value is KnownApplicationDraft {
  return fields(value, ["schemaVersion", "knowledge", "applications", "relations", "preparations"])
    && value.schemaVersion === 1 && list(value.knowledge, 0, 16) && value.knowledge.every(knowledge)
    && list(value.applications, 0, 16) && value.applications.every(application)
    && list(value.relations, 0, 16) && value.relations.every(relation)
    && list(value.preparations, 0, 16) && value.preparations.every(row => fields(row, ["description", "sourceRefs"])
      && statements(row.description) && refs(row.sourceRefs));
}

function assessment(value: unknown): value is RelationAssessment {
  return fields(value, ["relationId", "disposition", "applicationIds", "reason"]) && identity(value.relationId)
    && ["answered", "residual", "unsupported"].includes(String(value.disposition)) && refs(value.applicationIds) && statements(value.reason);
}

function comparison(value: unknown): value is ContentComparison {
  return fields(value, ["relationId", "priorRef", "kind", "reason", "citations"])
    && identity(value.relationId) && identity(value.priorRef)
    && ["same_question", "covered", "changed_conditions", "different_target", "undetermined"].includes(String(value.kind))
    && statements(value.reason) && citations(value.citations);
}

function review(value: unknown, report?: ReportContentSubmissionDiagnostic): value is ResidualReviewDraft {
  if (!fields(value, ["schemaVersion", "assessments", "comparisons", "selectedRelationId", "recommendation"])
    || value.schemaVersion !== 1 || !list(value.assessments, 0, 16) || !value.assessments.every(assessment)
    || !list(value.comparisons, 0, 32)
    || (value.selectedRelationId !== null && !identity(value.selectedRelationId))) return false;

  if (!value.comparisons.every((row, index) => {
    if (comparison(row)) return true;
    if (typeof row === "object" && row !== null && !citations("citations" in row ? row.citations : undefined)) {
      report?.({ field: `/comparisons/${index}/citations`, expected: "one to eight citations with evidenceRef and quote" });
    }
    return false;
  })) return false;

  const row = value.recommendation;

  return fields(row, ["kind", "reason", "citations"]) && ["continue", "revise", "end", "undetermined"].includes(String(row.kind))
    && statements(row.reason) && list(row.citations, 0, 8) && row.citations.every(citation => citations([citation]));
}

function parse<T>(json: string, guard: (value: unknown) => value is T): ContentResult<T> {
  if (typeof json !== "string" || json.length > 65536) return { ok: false, reason: "content_capacity" };
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return { ok: false, reason: "content_json_invalid" }; }
  return guard(raw) ? { ok: true, value: raw } : { ok: false, reason: "content_shape_invalid" };
}

/** Quotes identify a unique exact span in the original record, while diagnostics
 * expose only the submitted field and the rule for correcting it. */
function invalidContentCitations(items: readonly ContentCitation[], packet: ContentPacket, field: string,
  report?: ReportContentSubmissionDiagnostic): boolean {
  let invalid = false;
  for (const [index, citation] of items.entries()) {
    const record = packet.records.find(row => row.ref === citation.evidenceRef);
    if (record === undefined) {
      invalid = true;
      report?.({ field: `${field}/${index}/evidenceRef`, expected: "packet.records[].ref for the original record containing the quote" });
      continue;
    }

    const start = record.text.indexOf(citation.quote);
    if (start >= 0 && record.text.indexOf(citation.quote, start + 1) === -1) continue;

    invalid = true;
    report?.({ field: `${field}/${index}/quote`, expected: start < 0
      ? "an exact substring of the referenced packet.records[].text, including punctuation"
      : "a longer exact substring that appears once in the referenced packet.records[].text" });
  }
  return invalid;
}

function invalidSourceRefs(refs: readonly string[], visible: ReadonlySet<string>, field: string, expected: string,
  report?: ReportContentSubmissionDiagnostic): boolean {
  let invalid = false;
  for (const [index, ref] of refs.entries()) {
    if (visible.has(ref)) continue;
    invalid = true;
    report?.({ field: `${field}/${index}`, expected });
  }
  return invalid;
}

export function readKnownApplication(json: string, packet: ContentPacket, report?: ReportContentSubmissionDiagnostic): ContentResult<KnownApplicationDraft> {
  const parsed = parse(json, known);
  if (!parsed.ok) return parsed;

  const value = parsed.value;

  let invalidQuote = false;
  for (const name of ["knowledge", "applications", "relations"] as const) {
    const group = value[name];
    if (!invalidQuote && new Set(group.map(row => row.id)).size !== group.length) return { ok: false, reason: "content_reference_invalid" };
    for (const [index, row] of group.entries()) {
      invalidQuote = invalidContentCitations(row.citations, packet, `/${name}/${index}/citations`, report) || invalidQuote;
    }
  }
  if (invalidQuote) return { ok: false, reason: "content_quote_invalid" };

  const visible = new Set(packet.records.map(row => row.ref));

  // Semantic application is the domain model's responsibility; these checks prove only that it used visible identities.
  let invalid = false;
  for (const [index, row] of value.applications.entries()) {
    invalid = invalidSourceRefs(row.requirementRefs, visible, `/applications/${index}/requirementRefs`, "packet.records[].ref", report) || invalid;
    invalid = invalidSourceRefs(row.answerRefs, visible, `/applications/${index}/answerRefs`, "packet.records[].ref", report) || invalid;
  }
  for (const [index, row] of value.preparations.entries()) {
    invalid = invalidSourceRefs(row.sourceRefs, visible, `/preparations/${index}/sourceRefs`, "packet.records[].ref; sourceRefs can be empty", report) || invalid;
  }
  if (invalid) return { ok: false, reason: "content_reference_invalid" };

  return parsed;
}

export function readResidualReview(json: string, packet: ContentPacket, applied: KnownApplicationDraft,
  report?: ReportContentSubmissionDiagnostic): ContentResult<ResidualReviewDraft> {
  const parsed = parse(json, (value): value is ResidualReviewDraft => review(value, report));
  if (!parsed.ok) return parsed;

  const value = parsed.value, ids = new Set(applied.relations.map(row => row.id));
  const applicationIds = new Set(applied.applications.map(row => row.id));

  if (value.assessments.length !== ids.size || new Set(value.assessments.map(row => row.relationId)).size !== ids.size
    || value.assessments.some(row => !ids.has(row.relationId))) return { ok: false, reason: "content_review_incomplete" };

  if (value.assessments.some(row => row.applicationIds.some(id => !applicationIds.has(id))
    || (row.disposition === "answered" && row.applicationIds.length === 0))) return { ok: false, reason: "content_reference_invalid" };

  const visible = new Set(packet.records.map(row => row.ref));
  const answered = new Set(value.assessments.filter(row => row.disposition === "answered").map(row => row.relationId));
  let invalid = false;
  for (const [index, row] of value.comparisons.entries()) {
    if (!ids.has(row.relationId)) {
      invalid = true;
      report?.({ field: `/comparisons/${index}/relationId`, expected: "applied.relations[].id" });
    }
    if (!visible.has(row.priorRef)) {
      invalid = true;
      report?.({ field: `/comparisons/${index}/priorRef`, expected: "packet.records[].ref" });
    }
    if (row.kind === "covered" && !answered.has(row.relationId)) {
      invalid = true;
      report?.({ field: `/comparisons/${index}/kind`, expected: "covered requires the matching assessment to be answered with an applied result" });
    }
  }
  if (invalid) return { ok: false, reason: "content_reference_invalid" };

  let invalidQuote = false;
  for (const [index, row] of value.comparisons.entries()) {
    invalidQuote = invalidContentCitations(row.citations, packet, `/comparisons/${index}/citations`, report) || invalidQuote;
  }
  if (invalidContentCitations(value.recommendation.citations, packet, "/recommendation/citations", report) || invalidQuote) {
    return { ok: false, reason: "content_quote_invalid" };
  }

  if (value.selectedRelationId !== null && !value.assessments.some(row => row.relationId === value.selectedRelationId && row.disposition === "residual")) {
    return { ok: false, reason: "content_selection_invalid" };
  }

  return parsed;
}
