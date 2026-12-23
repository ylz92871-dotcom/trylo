import type { LearningIssueReport } from "../../../../control/coordination-contract.js";

/** Direct overlaps within one issue. A shared input does not make two reports identical.
 * A↔B and B↔C on distinct inputs say nothing about A↔C. */
function overlaps(reports: readonly LearningIssueReport[], field: "facts" | "evidenceRefs"): number[][] {
  const byValue = new Map<string, number[]>();

  reports.forEach((report, index) => {
    for (const value of new Set(report[field])) {
      const group = byValue.get(value);
      if (group) group.push(index);
      else byValue.set(value, [index]);
    }
  });

  // Several common references between the same reports need only one annotation.
  const groups = new Map<string, number[]>();
  for (const group of byValue.values()) if (group.length > 1) groups.set(group.join(","), group);
  return [...groups.values()];
}

/** Positions point into the unchanged request. Neither positions nor annotations are citable sources. */
export function reportLineage(reports: readonly LearningIssueReport[]) {
  const indexById = new Map(reports.map((report, index) => [report.reportId, index]));
  const reportCitations: [number, number][] = [];
  reports.forEach((report, index) => {
    for (const ref of report.evidenceRefs) {
      const target = indexById.get(ref);
      if (target !== undefined) reportCitations.push([index, target]);
    }
  });

  return { independence: "unverified" as const, sharedEvidence: overlaps(reports, "evidenceRefs"),
    reportCitations, repeatedFacts: overlaps(reports, "facts") };
}

/** PA's compact signal omits local indices because the underlying report list is only available on inspection. */
export function reportLineageSignal(reports: readonly LearningIssueReport[]) {
  const lineage = reportLineage(reports);
  return { independence: lineage.independence,
    ...(lineage.sharedEvidence.length ? { sharedEvidence: true } : {}),
    ...(lineage.reportCitations.length ? { reportCitations: true } : {}),
    ...(lineage.repeatedFacts.length ? { repeatedFacts: true } : {}) };
}
