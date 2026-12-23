import type { CentralLearningOpportunity, CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import { fields, sequence, text } from "../../validation/json-shape.js";
import { centralIssueSourceRefs } from "./runtime-source-issue-refs.js";

export const CENTRAL_TOOL_OPPORTUNITY_PREVIEW_CHARS = 240;

/** Model claim for discovery. The underlying issue and task evidence have their own addresses. */
export interface CentralToolOpportunityPreview {
  readonly source: "model";
  readonly need: string;
  readonly reason: string;
}

/** A previously delivered generic notice does not acknowledge an actual model claim. */
export function centralToolOpportunityNoticeRef(readRef: string, opportunity: CentralToolOpportunityPreview): string {
  return centralIssueSourceRefs(contentHashOf({ readRef, opportunity })).notice;
}

export interface CentralSourceCatalogNotice {
  readonly noticeRef: string;
  readonly readRef: string;
  readonly issueId: string;
  readonly owner: string;
  readonly problem: string;
  readonly reportCount: number;
  readonly toolOpportunity?: CentralToolOpportunityPreview;
}

interface CatalogEntry extends Omit<CentralSourceCatalogNotice, "noticeRef"> {
  readonly role: "original_report" | "known_learning_handoff_not_new_business";
  readonly noticeRef: string | null;
}

const notice = /^central-runtime-issue-notice:([a-f0-9]{64})$/;
const issue = /^central-runtime-issue:[a-f0-9]{64}$/;

function isEntry(value: unknown): value is CatalogEntry {
  const preview = typeof value === "object" && value !== null && Object.hasOwn(value, "toolOpportunity");
  if (!fields(value, ["issueId", "owner", "problem", "reportCount", "role", "noticeRef", "readRef", ...(preview ? ["toolOpportunity"] : [])])
    || !text(value.issueId, 512) || !text(value.owner, 256) || !text(value.problem, 200)
    || !sequence(value.reportCount) || value.reportCount < 1 || typeof value.readRef !== "string" || !issue.test(value.readRef)) return false;

  if (value.role === "known_learning_handoff_not_new_business") return !preview && value.noticeRef === null;

  if (value.role !== "original_report" || typeof value.noticeRef !== "string") return false;

  if (preview) {
    const opportunity = value.toolOpportunity;
    return value.owner === "tool" && fields(opportunity, ["source", "need", "reason"]) && opportunity.source === "model"
      && text(opportunity.need, CENTRAL_TOOL_OPPORTUNITY_PREVIEW_CHARS) && text(opportunity.reason, CENTRAL_TOOL_OPPORTUNITY_PREVIEW_CHARS)
      && value.noticeRef === centralToolOpportunityNoticeRef(value.readRef,
        { source: opportunity.source, need: opportunity.need, reason: opportunity.reason });
  }

  const address = notice.exec(value.noticeRef);

  return address !== null && value.readRef === `central-runtime-issue:${address[1]}`;
}

function originalCatalogEntries(material: CentralRuntimeMaterial) {
  if (material.kind !== "source" || material.ref !== `central-runtime-catalog:${contentHashOf(material.text)}`) return [];

  let value: unknown;

  try { value = JSON.parse(material.text); } catch { return []; } // Prose is not an authenticated catalog envelope.

  if (!fields(value, ["role", "availableIssues", "shownIssues", "nextReadRef", "entries"])
    || value.role !== "original_report_catalog_not_read_body" || !sequence(value.availableIssues) || !sequence(value.shownIssues)
    || !Array.isArray(value.entries) || value.entries.length > 64 || value.entries.length !== value.shownIssues
    || value.availableIssues < value.shownIssues || !value.entries.every(isEntry)
    || value.nextReadRef !== null && (typeof value.nextReadRef !== "string" || !/^central-runtime-issue-catalog:\d+$/.test(value.nextReadRef))) return [];

  const entries = value.entries;
  if (new Set(entries.map(entry => entry.issueId)).size !== entries.length) return [];

  const originals = entries.filter(entry => entry.role === "original_report");
  if (new Set(originals.map(entry => entry.noticeRef)).size !== originals.length) return [];

  if (canonicalJson(material.sourceRefs) !== canonicalJson(originals.map(entry => entry.noticeRef))) return [];

  return originals;
}

function publicNotice(entry: CatalogEntry): CentralSourceCatalogNotice | undefined {
  const { noticeRef, readRef, issueId, owner, problem, reportCount, toolOpportunity } = entry;
  return noticeRef === null ? undefined : { noticeRef, readRef, issueId, owner, problem, reportCount,
    ...(toolOpportunity === undefined ? {} : { toolOpportunity }) };
}

/** Only the original host catalog can acknowledge its actually displayed
 * notice positions. Its entries are not a read of the underlying reports. */
export function selectedCentralSourceNotices(material: CentralRuntimeMaterial,
  selectedRefs: readonly string[]): readonly CentralSourceCatalogNotice[] {
  const originals = originalCatalogEntries(material);
  return selectedRefs.flatMap(ref => {
    const entry = originals.find(row => row.noticeRef === ref);
    return entry === undefined ? [] : publicNotice(entry) ?? [];
  });
}

/** One optional, currently displayed Tool discovery address. Preserve the exact
 * view when the packer repeats, without consuming it for an unrelated operation. */
export function discoverableCentralToolNotice(material: CentralRuntimeMaterial,
  opportunities: readonly CentralLearningOpportunity[]): CentralSourceCatalogNotice | undefined {
  let notices = originalCatalogEntries(material).flatMap(row => publicNotice(row) ?? []);
  if (notices.length === 0 && material.ref.startsWith("central-source-navigation:")) {
    let value: unknown;
    try { value = JSON.parse(material.text); } catch { return undefined; }
    if (typeof value !== "object" || value === null || !("role" in value) || value.role !== "central_source_body_not_delivered"
      || !("sourceNotices" in value) || !Array.isArray(value.sourceNotices) || value.sourceNotices.length !== 1
      || !("originalRef" in value) || typeof value.originalRef !== "string" || canonicalJson(material.sourceRefs) !== canonicalJson([value.originalRef])
      || material.ref !== `central-source-navigation:${contentHashOf(value)}` || material.text !== canonicalJson(value)) return undefined;
    const entry: unknown = value.sourceNotices[0];
    if (typeof entry !== "object" || entry === null || Object.hasOwn(entry, "role")) return undefined;
    const original = { ...entry, role: "original_report" };
    if (!isEntry(original)) return undefined;
    const read = publicNotice(original);
    notices = read === undefined ? [] : [read];
  }

  for (const row of opportunities) {
    if (row.subject.plane !== "agent" || row.subject.domain !== "tool") continue;
    const { issueId } = row.subject;
    const found = notices.find(entry => entry.issueId === issueId && entry.readRef === row.sourceRef && entry.toolOpportunity !== undefined);
    if (found !== undefined) return found;
  }
  return undefined;
}
