import type { ProviderKind } from "../../adapters/provider/providers-file.js";

/**
 * `trylo providers …` argument parsing.
 *
 * One file per command family, like the auth and MCP families before it: the
 * dispatcher in `args.ts` gains one branch and this file owns the rest.
 *
 * The verbs are deliberately different shapes. `list` and `config` read, and
 * `config`'s id is optional because "what am I using right now" is the question
 * a person actually has; `models` and `switch` both require an id, because a
 * model list for "whatever" is not a question this CLI can answer and a switch
 * to nothing is not a switch. `add`/`remove`/`edit` are the writers, all
 * flag-driven because a declaration is four facts — id, kind, endpoint, model
 * — that no one wants to spell positionally or, worse, hand-edit into JSON.
 * `add` refuses a duplicate id (it is not `set`); `edit` patches named fields
 * and keeps the rest, including the account binding unless `--account` rebinds.
 */

export type ProvidersListOptions = {
  readonly json: boolean;
};

export type ProvidersModelsOptions = {
  readonly id: string;
  readonly json: boolean;
};

export type ProvidersSwitchOptions = {
  readonly id: string;
};

export type ProvidersConfigOptions = {
  /** Absent means "the provider a run would select right now". */
  readonly id?: string;
  readonly json: boolean;
};

export type ProvidersAddOptions = {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly endpoint: string;
  readonly model: string;
  /** The ledger account this provider binds to; absent means the family's current. */
  readonly account?: string;
  /** Declared context window in tokens; absent means compaction stays off unless asked. */
  readonly contextWindow?: number;
};

export type ProvidersRemoveOptions = {
  readonly id: string;
};

export type ProvidersEditOptions = {
  readonly id: string;
  /** Absent means "keep what the declaration has" — only an explicit value changes it. */
  readonly endpoint?: string;
  readonly model?: string;
  /** Absent means "keep the existing binding" — only an explicit value rebinds. */
  readonly account?: string;
  /** Absent means "keep the declared window" — only an explicit value changes it. */
  readonly contextWindow?: number;
};
