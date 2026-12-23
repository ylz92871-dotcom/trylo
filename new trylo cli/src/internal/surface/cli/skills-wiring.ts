import path from "node:path";
import { fileURLToPath } from "node:url";
import { readMediaConfiguration } from "../../adapters/media-generation/config.js";
import { createSkillCatalog } from "../../adapters/skills/catalog.js";
import { createNodeSkillReader, discoverSkills, type SkillRoot } from "../../adapters/skills/discover.js";
import type { SkillCatalogPort } from "../../ports/skills.js";
import { learnedSkillCatalog, type LearnedSkillCatalogInput } from "../../integration/skill-learning/catalog.js";
import { tryloHome } from "./session-paths.js";
import { SKILL_TOOL_NAME } from "../../adapters/tools/skill/names.js";
import { requestedSkillUse, type SkillUse } from "../../learning/agent/subsystems/skill/host/skill-use.js";
import { isHermesSkillTool } from "../../learning/agent/subsystems/skill/host/mcp-client-for.js";
import { SKILL_PROPOSALS_TOOL_NAME } from "../../learning/agent/subsystems/skill/host/pending-review.js";
import { isLegacyBootstrapText } from "./user-input-source.js";

/**
 * Where a run's skills come from (WP14.1/C51).
 *
 * Three discovered layers, most specific first: workspace, profile, and the
 * bundled official catalog. Like `projectContextFor`, this is frozen at
 * the turn boundary and rebuilt for the next turn — that rebuild is the whole
 * uninstall story (WP14.3): a deleted skill directory stops being offered and
 * stoppable of injection without any cache to clear.
 *
 * An empty discovery returns no catalog at all, so a workspace without skills
 * produces a tool table byte-identical to one that never heard of the feature.
 * Problems are the caller's to surface: they name the files a user wrote and
 * we could not use.
 */

export type SkillsWiring = {
  readonly catalog: SkillCatalogPort | undefined;
  readonly problems: ReadonlyArray<string>;
};

/** Decide before any directory scan. An explicitly selected team member
 * still owns its separate frozen skill and associated tool restrictions. */
export function skillsForTurn(homeDir: string, env: Readonly<Record<string, string | undefined>>, root: string,
  currentRequest: string | undefined): SkillsWiring & { use: SkillUse; teamCatalog: SkillCatalogPort | undefined } {
  const use = currentRequest === undefined || isLegacyBootstrapText(currentRequest) ? "ordinary" : requestedSkillUse(currentRequest);
  if (use === "ordinary") {
    const skills = skillsPortFor(homeDir, env, root);
    return { ...skills, use, teamCatalog: skills.catalog };
  }

  let explicit: SkillsWiring | undefined;
  const installed = () => (explicit ??= skillsPortFor(homeDir, env, root)).catalog;
  return { use, catalog: undefined, problems: [], teamCatalog: {
    list: () => installed()?.list() ?? [],
    load: (name, args) => installed()?.load(name, args) ?? { kind: "unknown_skill", name },
  } };
}

/** Preserve empty ceilings and all unrelated selections, including unknown
 * names that must still be reported by the normal turn-start checks. */
export function selectedForSkillUse(names: readonly string[], use: SkillUse) {
  return use === "ordinary" ? names : names.filter(name =>
    name !== SKILL_TOOL_NAME && name !== SKILL_PROPOSALS_TOOL_NAME && !isHermesSkillTool(name));
}

export function skillsPortFor(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  workspaceRoot: string,
  learned?: Omit<LearnedSkillCatalogInput, "contentRoot">,
): SkillsWiring {
  const roots: ReadonlyArray<SkillRoot> = [
    { source: "project", directory: path.join(workspaceRoot, ".trylo", "skills") },
    { source: "user", directory: path.join(tryloHome(homeDir, env), "skills") },
    { source: "builtin", directory: fileURLToPath(new URL("../../builtin-skills/", import.meta.url)) },
  ];
  const discovery = discoverSkills(roots, createNodeSkillReader());
  let browserFallback = false;
  let mediaProblem: string | undefined;
  try { browserFallback = readMediaConfiguration(env.TRYLO_MEDIA_CONFIG)?.browserFallback !== false; }
  catch { mediaProblem = "Invalid media connection configuration; the builtin browser fallback is unavailable until settings are corrected."; }
  // The browser-media skill stays mounted for ordinary standalone media
  // requests. It is not hidden just because a PPT Plus/Ultra tier is the
  // default; the PPT no-fallback rule (no browser handoff when the image
  // backend is unconfigured, disabled or unauthorized) lives in the skill
  // body, and the office adapter probes capabilities before generating.
  const skills = discovery.skills.filter(skill => browserFallback || skill.source !== "builtin" || skill.name !== "browser-media-creation");
  const installed = createSkillCatalog(skills);
  const learning = learned === undefined ? undefined : learnedSkillCatalog({ ...learned, contentRoot: workspaceRoot });
  const learnedCatalog = learning?.catalog;
  const descriptors = [...skills, ...(learnedCatalog?.list() ?? [])];
  const problems = [...discovery.problems, ...(learning?.problems ?? []), ...(mediaProblem === undefined ? [] : [mediaProblem])];

  if (descriptors.length === 0) return { catalog: undefined, problems };

  return { problems, catalog: {
    list: () => descriptors,

    load(name, args) {
      const result = installed.load(name, args);
      return result.kind === "loaded" ? result : learnedCatalog?.load(name, args) ?? result;
    },
  } };
}
