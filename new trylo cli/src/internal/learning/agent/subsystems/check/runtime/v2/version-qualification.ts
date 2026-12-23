import { contentHashOf } from "../../../../../control/hash.js";
import type { CheckSample, LearnedChecker } from "../../domain/v2/contracts.js";
import type { CheckerCatalog, CheckerVersion } from "./contracts.js";
import { checkerExperienceHasSharedOracle } from "./feedback.js";

export type CheckerVersionQualification = "working" | "supported" | "rejected" | "evidence_withdrawn";

/** Read-time qualification only. The original report and its historical supersession remain immutable. */
export function deriveCheckerVersionQualification(catalog: CheckerCatalog, version: CheckerVersion): CheckerVersionQualification {
  if (version.evaluation === undefined) return "working";
  if (version.validationSamples?.some(sample => checkerSampleUsesWithdrawnLabel(catalog, version.checker, sample))) return "evidence_withdrawn";
  return version.evaluation.status === "supported" ? "supported" : "rejected";
}

export function checkerSampleUsesWithdrawnLabel(catalog: CheckerCatalog, checker: LearnedChecker, sample: CheckSample): boolean {
  const { scope, requirementRef, requirementDigest } = checker.applicability;
  if (sample.oracle.kind !== "user_correction") return false;
  return catalog.experiences.some(entry => {
    const experience = entry.value, assessment = experience.assessment;

    // A manual independent label for the same output is a separate source of evidence.
    if (experience.id !== sample.id || experience.scope !== scope || assessment === undefined
      || assessment.kind !== sample.oracle.kind || assessment.sourceRef !== sample.oracle.sourceRef
      || experience.requirements.ref !== requirementRef || experience.requirements.digest !== requirementDigest
      || sample.oracle.requirementDigest !== experience.requirements.digest
      || contentHashOf(experience.facts) !== contentHashOf(sample.input)) return false;

    return !checkerExperienceHasSharedOracle(catalog, experience);
  });
}
