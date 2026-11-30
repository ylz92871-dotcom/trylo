import { ASK_POLICIES, isAskPolicy } from "./args-primitives.js";
import { readValue, usageError } from "./args-tokens.js";
import { emptyToolListMessage, isApprovableToolName, unknownToolMessage } from "./permission-plan.js";
import type { RunParseState } from "./args-run.js";

/**
 * `run` option assembly: from a filled parse state to `RunCommandOptions`.
 *
 * Split out of `args-run.ts` so both files stay under the package file limit.
 * Token consumption stays in `args-run.ts`; everything that *decides* —
 * closed-set checks, conflicts, defaults — lives here. The `RunParseState`
 * import is type-only, so there is no runtime cycle back to the consumer.
 */

/**
 * A comma-separated list of tool names. Only whole names are accepted — a
 * family (`Bash(git:*)`) is not something this CLI can approve one call at a
 * time. Unknown names are a usage error, not a silent denial; MCP names pass
 * by syntax (see `isApprovableToolName`), existence is the sandbox's call.
 */
export function readToolList(
  raw: string,
): { readonly ok: true; readonly names: ReadonlyArray<string> } | { readonly ok: false; readonly message: string } {
  const names = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (names.length === 0) {
    return { ok: false, message: emptyToolListMessage() };
  }

  const unknown = names.filter((name) => !isApprovableToolName(name));
  if (unknown.length > 0) {
    return { ok: false, message: unknownToolMessage(unknown) };
  }

  return { ok: true, names };
}

/**
 * The three permission flags. `--ask` picks a policy, the two lists name tools;
 * all three are read here rather than downstream so a bad value is a usage
 * error (exit 2) instead of a run that quietly decides differently.
 *
 * Returns `undefined` when the flag is not one of these three.
 */
export function consumePermissionFlag(
  state: RunParseState,
  argv: ReadonlyArray<string>,
  index: number,
  name: string,
  inlineValue: string | undefined,
): number | undefined {
  if (name !== "ask" && name !== "allow-tools" && name !== "deny-tools") {
    return undefined;
  }

  const read = readValue(argv, index, inlineValue);
  if (read.error !== undefined) {
    state.error = usageError(
      `option --${name} ${read.error}`,
      `pass a value, for example --${name}=<value>`,
    );
    return argv.length;
  }

  const raw = read.value ?? "";

  if (name === "ask") {
    if (!isAskPolicy(raw)) {
      state.error = usageError(
        `unknown --ask policy: ${raw}`,
        `use one of: ${ASK_POLICIES.join(", ")}`,
      );
      return read.next;
    }

    state.ask = raw;

    return read.next;
  }

  const list = readToolList(raw);
  if (!list.ok) {
    state.error = usageError(`--${name} ${list.message}`, `for example --${name}=write_file`);
    return argv.length;
  }

  if (name === "allow-tools") {
    state.allowTools = list.names;
  } else {
    state.denyTools = list.names;
  }

  return read.next;
}
