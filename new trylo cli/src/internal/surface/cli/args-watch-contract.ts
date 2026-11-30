
/**
 * `watch` argument parsing — sleeping until something happens (WP26 / A07).
 *
 * Five verbs: `add`, `list`, `cancel`, `check`, `forget`. `check` exists
 * because otherwise the only way to observe a condition is to wait for the
 * daemon to fire it, and a thing nobody can dry-run is a thing nobody can
 * trust. `forget` exists because a terminal watch (fired/cancelled) is a
 * record, and a record nobody can drop is a leak.
 *
 * ## Why this file mirrors `args-schedule.ts`
 *
 * The schedule parser returns the two shapes `args-primitives.ts` already has
 * (`family_help` and `error`) and lets the handler read raw argv. This parser
 * does the same for the same reason: the `ParsedCommand` union is owned
 * elsewhere, and growing it for five verbs would couple this family to that
 * file's edit. The option types below are the real contract, validated here
 * rather than downstream, so a bad `--at` is still a usage error the person
 * sees before any file is touched.
 *
 * ## The trigger selectors, and why exactly one is required
 *
 * A watch waits for one thing: a file to exist, a file to contain a string, a
 * command to have exited with a code, a flag to be set, or a wall-clock moment
 * (`--at` absolute, `--in` relative). Zero selectors means "wait for nothing",
 * and two means "wait for which?" — both are refused before anything is armed.
 * `--file-contains` additionally needs `--needle`, because "contains" without
 * the string is the same as "exists" misspelled.
 */

export type WatchAddTrigger =
  | { readonly kind: "file_exists"; readonly relativePath: string }
  | { readonly kind: "file_contains"; readonly relativePath: string; readonly needle: string }
  | { readonly kind: "command_exit"; readonly exitCode: number }
  | { readonly kind: "flag_set"; readonly flag: string }
  | { readonly kind: "deadline_at"; readonly atText: string }
  | { readonly kind: "deadline_in"; readonly inText: string };

export type WatchAddOptions = {
  readonly message: string;
  readonly sessionId: string;
  readonly trigger: WatchAddTrigger;
  readonly fireNow: boolean;
  readonly json: boolean;
};

export type WatchListOptions = {
  readonly sessionId: string | undefined;
  readonly json: boolean;
};

export type WatchCancelOptions = {
  readonly watchId: string;
  readonly json: boolean;
};

export type WatchCheckOptions = {
  readonly watchId: string;
  readonly json: boolean;
};

export type WatchForgetOptions = {
  readonly watchId: string;
  readonly json: boolean;
};

export type WatchVerb =
  | { readonly verb: "add"; readonly options: WatchAddOptions }
  | { readonly verb: "list"; readonly options: WatchListOptions }
  | { readonly verb: "cancel"; readonly options: WatchCancelOptions }
  | { readonly verb: "check"; readonly options: WatchCheckOptions }
  | { readonly verb: "forget"; readonly options: WatchForgetOptions };

/**
 * What the parser can answer with.
 *
 * `error` is distinct from `help` on purpose, for the same reason the
 * schedule parser states: a malformed watch id is a mistake about the id
 * shape, and answering it with general help reads as "re-read the manual"
 * rather than "that is not an id".
 */
export type WatchParse =
  | WatchVerb
  | { readonly verb: "help" }
  | { readonly verb: "error"; readonly message: string; readonly hint: string };
