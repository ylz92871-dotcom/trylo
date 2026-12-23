import type { HermesToolProfile } from "./client.js";
import type { SkillRecommendations } from "../control/application-feedback.js";
import type { createHermesNativeContext } from "./native-context.js";
import { normalContextPrompt, normalContextTools } from "./normal-context.js";

// Earlier hosts can provide only exclusions. Missing outcomes stay unknown.
type DiscoveryHistory = SkillRecommendations | SkillRecommendations["withheld"] | undefined;

function discoveryFilters(supplied: DiscoveryHistory) {
  if (supplied === undefined) return {};
  const { withheld, passed, caution } = "withheld" in supplied ? supplied : { withheld: supplied, passed: [], caution: [] };
  return {
    ...(withheld.length ? { withheld } : {}),
    ...(passed.length ? { passed } : {}),
    ...(caution.length ? { caution } : {}),
  };
}

/** Bind native discovery/observation once; the host lends the actual final table later. */
export function bindHermesNormalContext(profile: HermesToolProfile,
  native: Pick<ReturnType<typeof createHermesNativeContext>, "context" | "recordView">, warn: (code: string) => void,
  recommendations?: () => Promise<DiscoveryHistory>) {
  return { profile,
    async promptForTools(mountedTools: readonly string[] | undefined, signal?: AbortSignal) {
      if (normalContextTools(profile, mountedTools) === undefined) return "";
      try {
        const filters = discoveryFilters(await recommendations?.());
        const context = await native.context({ maxPromptChars: 15_000,
          ...filters,
          ...(mountedTools === undefined ? {} : { availableTools: mountedTools, availableToolsets: [] }) }, signal);
        return context.ok ? normalContextPrompt(context.prompt, profile,
          mountedTools === undefined ? {} : { mountedTools }) : "";
      } catch {
        if (!signal?.aborted) warn("hermes_normal_context_unavailable");
        return "";
      }
    },
    observer: { viewed: (input: { readonly name: string }, signal?: AbortSignal) => native.recordView(input, signal), warn },
  };
}
