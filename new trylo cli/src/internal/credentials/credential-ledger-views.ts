import { CREDENTIAL_FORMAT_VERSION, type CredentialFailure, type CredentialLedgerDocument, type CredentialProviderId, type CredentialPublicView, type CredentialResult, type CredentialSecretsView } from "../ports/credentials.js";
import { collectEntries, mergePublic } from "./merge.js";
import { failure } from "./records.js";
import { statusRowFor, type ResolveInput } from "./resolve.js";
import type { LedgerStore } from "./ledger-store.js";

/**
 * The port's verbs, split from the factory so no single function carries the
 * whole surface (WP §0: Flash must not deliver a 200-line closure again, and
 * adversarial #12 makes `compose.ts` over 60 lines a red).
 *
 * Every verb is a small function over three injected inputs — the ledger store,
 * the environment snapshot and the clock — and returns a `Result`. Nothing here
 * touches `process.env`, `Date.now()` or the filesystem directly.
 */

export type PortDeps = {
  readonly store: LedgerStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => string;
  readonly crypto: { readonly randomUUID: () => string };
  /** True when this port resolves the project layer (a projectDir was configured). */
  readonly hasProject: boolean;
};

/** Read both scopes once. Every verb that needs resolution starts here. */
export function readLedgers(deps: PortDeps): { user: CredentialLedgerDocument; project: CredentialLedgerDocument } | CredentialFailure {
  const user = deps.store.read("user");
  if (!user.ok) {
    return user;
  }

  const project = deps.store.read("project");
  if (!project.ok) {
    return project;
  }

  return { user: user.document, project: project.document };
}

export function resolveInput(
  deps: PortDeps,
  ledgers: { user: CredentialLedgerDocument; project: CredentialLedgerDocument },
  providerId: CredentialProviderId,
): ResolveInput {
  return {
    providerId,
    env: deps.env,
    project: ledgers.project,
    hasProject: deps.hasProject,
    user: ledgers.user,
  };
}

// ---------------------------------------------------------------------------
// exports
// ---------------------------------------------------------------------------

export function exportPublicView(deps: PortDeps): CredentialResult<CredentialPublicView> {
  const ledgers = readLedgers(deps);
  if ("ok" in ledgers) {
    return ledgers;
  }

  const status = (["openai-compatible", "fixture"] as const).map((providerId) =>
    statusRowFor(resolveInput(deps, ledgers, providerId)),
  );
  const collected = collectEntries(ledgers.user, deps.hasProject ? ledgers.project : undefined);

  return { ok: true, value: mergePublic({ status, ...collected }) };
}

export function exportSecretsView(
  deps: PortDeps,
  options: { readonly confirm: boolean },
): CredentialResult<CredentialSecretsView> {
  if (options.confirm !== true) {
    return failure("confirm_required", "exportSecrets requires { confirm: true }");
  }

  const ledgers = readLedgers(deps);
  if ("ok" in ledgers) {
    return ledgers;
  }

  const projectRecords = deps.hasProject ? ledgers.project.records : [];

  return {
    ok: true,
    value: {
      formatVersion: CREDENTIAL_FORMAT_VERSION,
      records: [...ledgers.user.records, ...projectRecords],
    },
  };
}
