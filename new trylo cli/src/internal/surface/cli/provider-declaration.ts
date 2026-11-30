import type { DocumentFailureCode, ProviderKind } from "../../adapters/provider/providers-file.js";
import { capabilitiesFor, PROVIDER_KINDS } from "../../adapters/provider/providers-file.js";

// ---------------------------------------------------------------------------
// `providers add`
// ---------------------------------------------------------------------------

/** One new declaration, exactly as `providers add` was given it. */
export type AddDeclaration = {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly endpoint: string;
  readonly model: string;
  readonly accountId?: string;
  readonly contextWindow?: number;
};

export type AddResult =
  | { readonly ok: true; readonly id: string; readonly created: boolean }
  | {
      readonly ok: false;
      readonly code: "invalid_id" | "reserved_id" | "duplicate_id" | "missing_field" | "write_failed" | DocumentFailureCode;
      readonly detail: string;
      readonly known?: ReadonlyArray<string>;
    };

/**
 * Declared ids are flag values and file keys, so the charset is as tight as the
 * credential ledger's account ids: a space or an `=` in an id is a syntax
 * accident waiting for a shell, and an id nobody can type is a declaration
 * nobody can select.
 */
export const DECLARED_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function invalidIdReason(id: string): string | undefined {
  if (id.length === 0) {
    return "a provider id is required";
  }

  if (!DECLARED_ID_PATTERN.test(id)) {
    return `provider id ${JSON.stringify(id)} is not usable: letters, digits, "-" and "_", starting with a letter`;
  }

  return undefined;
}

/** Shared form/command validation before any credential or declaration is written. */
export function validateDeclaration(declaration: AddDeclaration): Extract<AddResult, { ok: false }> | undefined {
  const idReason = invalidIdReason(declaration.id);
  if (idReason !== undefined) return { ok: false, code: "invalid_id", detail: idReason };

  if (RESERVED_DECLARED_IDS.includes(declaration.id)) return { ok: false, code: "reserved_id", detail: `${declaration.id} is a built-in provider and cannot be redefined` };

  const missing: string[] = [];

  if (declaration.endpoint.trim().length === 0) missing.push("--endpoint");

  if (declaration.model.trim().length === 0) missing.push("--model");

  if (missing.length > 0) return { ok: false, code: "missing_field", detail: `${declaration.kind} needs ${missing.join(" and ")}` };

  return undefined;
}

/** The ids `providers add` may not take: they are the shipped providers. */
export const RESERVED_DECLARED_IDS: ReadonlyArray<string> = [...PROVIDER_KINDS];

/**
 * The capability block a new declaration gets, from the same defaults the
 * decoder applies to a hand-written one.
 *
 * The declared model is also the declared model *list*, so `providers models
 * <id>` has something true to say; a run still reads `entry.model`, which is
 * the same string.
 */
export function capabilitiesForNewDeclaration(kind: ProviderKind, endpoint: string, model: string, contextWindow?: number) {
  return {
    ...capabilitiesFor(kind, {}),
    models: [model],
    endpoint,
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
}
