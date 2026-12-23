import { displayWidth, renderTurnBody } from "./frame.js";
import { promptLayout } from "./prompt-layout.js";
import { createComposerScreen } from "./composer-screen.js";
import { bodyGeometry, type TuiIo } from "./io.js";
import type { TuiState } from "./state.js";
import { noPaint, stripAnsi, type TuiPaint } from "./theme.js";
import { railWidth, withProgressRail } from "./work-progress.js";
import { fitText } from "./text.js";

/**
 * The turn's live region (WP D3).
 *
 * Until this existed the shell collected every event and wrote the new lines
 * once, after the turn had ended, so a long answer appeared all at once. The
 * region is now redrawn as events arrive: the cursor moves back over the lines
 * this turn has already drawn (`\x1b[{n}A`), everything from there down is
 * cleared (`\x1b[J`), and the content is written again with the status bar
 * under it.
 *
 * Two properties are what make that safe. Nothing is dropped — a deferred
 * repaint draws the *latest* state, and `settle` draws once more whatever is
 * still pending, so the final paint always holds the whole turn. And the line
 * count is remembered exactly: the next paint moves up by the number of lines
 * the previous one wrote, not by the number it meant to write.
 *
 * Nothing here runs outside a terminal. The shell is only entered when stdin
 * is a TTY (`handleReplEntry`); a piped `trylo` is the line REPL itself, which
 * emits no cursor movement at all (WP D3, criterion A6).
 */

/** How long a repaint may be deferred: about thirty frames a second (WP D3). */
export const PAINT_INTERVAL_MS = 33;

export type Painter = {
  readonly refresh?: () => void;
  readonly dispose?: () => void;
  /** Redraw the turn's content so far. Coalesced; the text is never dropped. */
  readonly request: (state: TuiState) => void;
  /** One last redraw, without the status bar, and then nothing more. */
  readonly settle: (state: TuiState) => void;
  /** Pause repainting so an approval panel can own the terminal without being erased. */
  readonly pause: () => void;
  /** Resume repainting from the latest state. */
  readonly resume: () => void;
};

export function createPainter(io: TuiIo, before: number, paint: TuiPaint = noPaint): Painter {
  const schedule = io.schedule ?? defaultSchedule;
  let painted = 0;
  let pending = false;
  let closed = false;
  let paused = false;
  let latest: TuiState | undefined;
  let from = before;
  let previousRows: ReadonlyArray<string> = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  // Advanced on every repaint, which is what makes the spinner move: the frame
  // is redrawn about thirty times a second, and a screen that changes is a
  // screen nobody assumes has hung.
  let tick = 0;

  const screen = io.screen ?? createComposerScreen({
    write: io.write, columns: () => io.size().columns, rows: () => io.size().rows,
  });

  const clear = (): void => {
    if (io.captureView !== undefined) {
      screen.clear();
      return;
    }

    const { columns, rows } = io.size();
    if (painted > 0) {
      painted = previousRows.reduce((count, row) => count + Math.max(1, Math.ceil(displayWidth(stripAnsi(row)) / Math.max(1, columns))), 0);
      io.write("\x1b[" + Math.min(painted, Math.max(1, rows - 1)) + "A");
    }

    io.write("\x1b[J");
    previousRows = [];
    painted = 0;
  };

  const draw = (state: TuiState, withStatus: boolean): void => {
    tick += 1;
    const size = io.size();
    const input = withStatus ? io.captureView?.() : undefined;
    const rail = input ? railWidth(state, size) : 0;
    const prompt = input === undefined ? undefined : promptLayout(
      input, { kind: "capture", state, tick, rail: rail > 0 }, { columns: size.columns, rows: Math.min(8, Math.ceil(size.rows / 2)) }, paint,
    );
    const room = Math.max(1, size.rows - (prompt?.rows.length ?? 0) - 2);
    const { width, indent } = bodyGeometry(io, rail);
    const content = (source: TuiState, bar: boolean) => {
      const body = renderTurnBody(source, from, width, bar, paint, tick, io.captureView ? "conversation" : "inline");
      return body === "" ? [] : body.split("\n").map(row => indent + row);
    };

    // Never leave a spinner in scrollback. A parallel tool may finish after a long reply.
    let stableEnd = state.reasoning?.from ?? state.lines.length;
    if (state.toolsInFlight.size) {
      for (let i = state.lines.length - 1; i >= from; i -= 1) {
        const tool = state.lines[i]?.tool;
        if (tool?.kind === "request" && state.toolsInFlight.has(tool.id)) stableEnd = Math.min(stableEnd, i);
      }
    }
    const stable = withStatus ? content({
      ...state, lines: state.lines.slice(0, stableEnd), pending: undefined,
    }, false) : [];
    if (stable.length > room) {
      clear();
      io.write(stable.join("\n") + "\n");
      from = stableEnd;
    }

    const rows = content(state, withStatus && !prompt);
    const visible = withStatus && rows.length > room
      ? [fitText("… 正在生成，完成后保留完整内容", width - 1), ...rows.slice(1 - room)].slice(-room)
      : rows;

    if (prompt !== undefined) {
      const displayed = withProgressRail(visible, state, size, room, paint);
      const body = displayed.length > 0 ? [...displayed, ""] : [];
      screen.draw([...body, ...prompt.rows], body.length + prompt.cursorRow, prompt.cursorColumn, body.length);
      return;
    }

    clear();
    io.write(visible.join("\n") + (io.screen && !withStatus ? "\n\n" : "\n"));
    painted = withStatus ? visible.length : 0;
    previousRows = withStatus ? visible : [];
  };

  return {
    refresh() { if (!paused && !closed && latest !== undefined) draw(latest, true); },

    dispose() {
      closed = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
    },

    request(state) {
      latest = state;

      if (io.schedule === undefined && heartbeat === undefined && state.running) {
        heartbeat = setInterval(() => {
          if (!paused && !closed && !pending && latest !== undefined) draw(latest, true);
        }, 120);
        heartbeat.unref();
      }

      if (paused || pending || closed) {
        return;
      }

      pending = true;
      schedule(() => {
        pending = false;
        if (!paused && !closed && latest !== undefined) {
          draw(latest, true);
        }
      }, PAINT_INTERVAL_MS);
    },

    settle(state) {
      closed = true;

      if (heartbeat !== undefined) clearInterval(heartbeat);

      pending = false;

      if (paused) {
        return;
      }

      draw(state, false);
    },

    pause() {
      if (!paused && !closed && latest !== undefined) clear();
      paused = true;
      pending = false;
    },

    resume() {
      if (!paused) {
        return;
      }

      paused = false;

      if (!closed && latest !== undefined) {
        draw(latest, true);
      }
    },
  };
}

function defaultSchedule(flush: () => void, milliseconds: number): void {
  // A repaint must never be the reason the process is still alive.
  setTimeout(flush, milliseconds).unref();
}
