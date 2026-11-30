
export type TurnDiffOp = "added" | "deleted" | "updated" | "moved";

export type TurnDiffChange = {
  /** Workspace-relative, POSIX separators — the same key the journal uses. */
  readonly path: string;
  readonly op: TurnDiffOp;
  /** Set for `moved`: where the bytes came from. */
  readonly from?: string;
  /**
   * The unified-diff preview the commit rendered from the ops that landed.
   * Absent when the producer retained no renderable content (single-file
   * overwrite without a before image): the file still counts in the summary
   * and is listed in the trailer, never invented.
   */
  readonly preview?: string;
  /**
   * False when the delta is partial, truncated, or otherwise inexact.
   * One inexact change invalidates the whole turn (Codex: `!delta.is_exact()`),
   * because a net diff built on a partial delta would read as complete.
   */
  readonly exact: boolean;
  /**
   * True for `added` when the file did not exist before this turn's write
   * (`apply_patch` reports `created` vs `overwritten`). It is what lets an
   * add-then-delete collapse to net zero instead of rendering a deletion of
   * something the turn itself created.
   */
  readonly isNew?: boolean;
  /**
   * True for `moved` when the destination already existed. Pairing is then
   * refused (Codex: `baseline.contains(dest)` skips): the destination renders
   * as content change, the origin as deletion.
   */
  readonly overwrote?: boolean;
  /**
   * Delete-style preview for a moved-away origin, when the producer retained
   * one. Absent, the origin renders as a header-only deletion that points at
   * the turn checkpoint instead of fabricating content.
   */
  readonly originPreview?: string;
  /**
   * True when the bytes are not text. Rendered as a `Binary files … differ`
   * line, never as +/- rows. Producers set this; the tracker never sniffs.
   * (No current producer sets it: reserved, see the WP11 record F13.)
   */
  readonly binary?: boolean;
};

export type TurnDiffSummary = {
  /** Distinct paths with a surviving net change. */
  readonly files: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly binaryFiles: number;
  /** Paths hit more than once this turn; only the last preview is shown. */
  readonly collapsed: number;
  /** Changed files with no retained preview (listed in the trailer). */
  readonly unrendered: number;
};

export type TrackedChange = {
  readonly from: string | undefined;
  readonly preview: string | undefined;
  readonly binary: boolean;
  readonly writes: number;
};

/**
 * One turn's net diff. Create per turn, feed in commit order, read once.
 *
 * Rename pairing mirrors Codex `rename_pairs`, evaluated at render time so
 * later events in the same turn can still break the pairing:
 *
 * - `dest == origin` never pairs (recorded as no origin at track time);
 * - the origin reappearing under its old name (`current.has(origin)`)
 *   breaks the pairing: the destination renders as an addition, the origin
 *   as itself — never both a rename and an addition of the same name;
 * - an origin the turn itself created (`createdThisTurn`) never pairs: there
 *   is no earlier state to rename from;
 * - a destination that already existed (`overwrote`, or a tombstone proving
 *   prior existence) never pairs: the destination renders as content change,
 *   the origin as deletion.
 */
export type TurnDiffTracker = {
  track(change: TurnDiffChange): void;
  invalidate(reason: string): void;
  readonly valid: boolean;
  readonly invalidReason: string | undefined;
  unifiedDiff(): string | undefined;
  summary(): TurnDiffSummary;
};
