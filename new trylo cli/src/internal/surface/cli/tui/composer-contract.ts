import type { ComposerView } from "./composer-view.js";
import type { Binding } from "./keybindings.js";
import type { ChoiceRequest } from "./choice.js";
import type { PromptContext } from "./prompt-layout.js";
import type { TuiPaint } from "./theme.js";
import type { ComposerScreen } from "./composer-screen.js";

/**
 * The prompt composer (WP23.2 / C81, L39, L40).
 *
 * The raw key source feeds it; it owns the one echo of what the person is
 * typing, and routes keys to the machines that do the work: the buffer
 * (`composer-buffer.ts`) for text and pastes, history (`composer-history.ts`)
 * for the walk and the Ctrl-R search, the binding table (`keybindings.ts`)
 * for everything a person may rebind. What it does *not* own is where lines
 * go after Enter — at the prompt the caller resolves the composed text,
 * mid-run the input queue stages it (`mid-run-input.ts`), and a foreign
 * reader (the approval panel, a menu, the echo-off secret reader) is wrapped
 * by `borrowTerminal`, which suspends this composer so two readers never hold
 * the same stream.
 *
 * Paste protection has two layers and trusts them in this order: a bracketed
 * paste the terminal announced is a paste, full stop; everything else runs
 * through the burst machine (`paste-burst.ts`), whose semantics are ported
 * from Codex. A paste arrives as one string with its newlines inside — one
 * submission, never one command per line.
 *
 * Ctrl-C is not decided here: the key is routed to the shell's interrupt
 * machine (`interrupt.ts`), which already owns the once-cancels, twice-exits
 * contract; this module only carries out the "clear the line" action it is
 * told about.
 */

export type ComposerIo = {
  readonly write: (text: string) => void;
  readonly columns: () => number;
  readonly rows?: () => number;
  readonly paint?: TuiPaint;
};

/**
 * The terminal, as the composer may use it. `start` delivers decoded chunks
 * and takes raw mode; `suspend` detaches the listener and leaves raw mode, so
 * a foreign reader owns the stream alone; `resume` undoes `suspend`; `stop`
 * is final. Raw mode follows the listener because with it on the terminal
 * sends bytes instead of lines.
 */
export type ComposerKeys = {
  readonly onResize?: (redraw: () => void) => void;
  readonly start: (onChunk: (chunk: string) => void) => void;
  readonly suspend: () => void;
  readonly resume: () => void;
  readonly stop: () => void;
};

/** What the interrupt machine decided; the composer only obeys it. */
export type ComposerInterrupt = { readonly kind: "none" } | { readonly kind: "clear_input"; readonly note: string };

export type ComposerOptions = {
  readonly screen?: ComposerScreen;
  readonly onOrdinaryKey?: () => void;
  readonly io: ComposerIo;
  readonly keys: ComposerKeys;
  readonly platform?: string;
  /** Asked once per Ctrl-C; the shell's machine, not this file, decides. */
  readonly onInterrupt?: () => ComposerInterrupt;
  /** Open the buffer in the user's editor; absent means the action does nothing. */
  readonly editInEditor?: (text: string) => Promise<string | undefined>;
  /** The effective binding table; absent means the defaults. */
  readonly bindings?: ReadonlyArray<Binding>;
  /** Milliseconds since the epoch, for the burst machine's intervals. */
  readonly now?: () => number;
  /** An idle flush releases the last typed character without a second key. */
  readonly schedule?: (flush: () => void, milliseconds: number) => () => void;
  readonly onCaptureChange?: () => void;
};

export type Composer = {
  readonly choose: (request: ChoiceRequest) => Promise<string | undefined>;
  readonly captureView: () => ComposerView | undefined;
  /**
   * Compose one line at the prompt. Resolves with the submitted text (a paste
   * may contain newlines), or `undefined` at end of input.
   */
  readonly compose: (prompt?: string, context?: PromptContext) => Promise<string | undefined>;
  /** Capture mid-run submissions; the painter displays the draft through captureView. */
  readonly beginCapture: (onLine: (line: string) => void) => void;
  readonly endCapture: () => void;
  /** True once the person ended input (Ctrl-D on an empty buffer). */
  readonly isEof: () => boolean;
  /**
   * A line submitted when nobody was composing and nothing was capturing —
   * typeahead between the prompts. Served before the next composition, in
   * order; words are never dropped because they arrived between two readers.
   */
  readonly takePending: () => string | undefined;
  /**
   * Lend the terminal to another reader: the composer stops listening and
   * leaves raw mode, the borrowed read runs, and listening resumes after.
   */
  readonly borrowTerminal: <T>(read: () => Promise<T>) => Promise<T>;
  /** Stop for good: detach from the key source and leave raw mode. */
  readonly stop: () => void;
};
