import { createKeyDecoder, type KeyDecoder, type KeyEvent } from "./keys.js";
import { createPasteBurst } from "./paste-burst.js";
import { renderComposer, type ComposerView } from "./composer-view.js";
import { resolveBindings } from "./keybindings.js";
import { createComposerBuffer } from "./composer-buffer.js";
import { createComposerHistory } from "./composer-history.js";
import { applyBurstDecisions, applyBurstEnter } from "./composer-paste.js";
import { createActionDispatch } from "./composer-actions.js";
import { createChoice } from "./choice.js";
import { createCommandMenu } from "./composer-commands.js";
import { createComposerScreen } from "./composer-screen.js";
import { choiceLayout, promptLayout, submittedRows, type PromptContext } from "./prompt-layout.js";
import { noPaint } from "./theme.js";
import { applyComposerKey } from "./composer-key.js";
import { type ComposerOptions, type Composer } from "./composer-contract.js";
export type { ComposerIo, ComposerKeys, ComposerInterrupt, ComposerOptions, Composer } from "./composer-contract.js";

export function createComposer(options: ComposerOptions): Composer {
  const io = options.io;
  const keys = options.keys;
  const now = options.now ?? Date.now;
  const burst = createPasteBurst(options.platform);
  const decoder: KeyDecoder = createKeyDecoder();
  const bindings = options.bindings ?? resolveBindings([]);
  const buf = createComposerBuffer();

  let prompt = "";
  let context: PromptContext | undefined;
  const paint = io.paint ?? noPaint;
  const size = () => ({ columns: io.columns(), rows: io.rows?.() ?? 24 });
  /** The prompt's own waiter, when one is composing. */
  let composing: ((line: string | undefined) => void) | undefined;
  let onCaptureLine: ((line: string) => void) | undefined;
  let eof = false;
  let stopped = false;
  let loans = 0;
  let cancelFlush: (() => void) | undefined;
  const screen = options.screen ?? createComposerScreen(io);
  const commandMenu = createCommandMenu();
  let panel: { readonly model: ReturnType<typeof createChoice>; readonly resolve: (id: string | undefined) => void } | undefined;
  const schedule = options.schedule ?? scheduleFlush;
  /** Lines submitted when no reader was listening; served in order, first. */
  const pending: string[] = [];

  const live = (): boolean => composing !== undefined;

  const commands = () => live() ? commandMenu.matches(buf.text()) : [];

  const draw = (): void => {
    if (loans > 0 || stopped) {
      return;
    }

    if (panel !== undefined) {
      const layout = choiceLayout(panel.model, size(), paint, screen.isEmpty());
      screen.draw(layout.rows, layout.cursorRow, layout.cursorColumn);
      return;
    }

    if (!live()) {
      if (onCaptureLine !== undefined) options.onCaptureChange?.();
      return;
    }

    const view: ComposerView = { text: buf.text(), cursor: buf.cursor(), prompt, footer: hist.footer() };
    const composed = context === undefined
      ? renderComposer(view, io.columns())
      : promptLayout(view, context, size(), paint, commandMenu);
    const extra = context === undefined ? commandMenu.rows(buf.text(), io.columns()) : [];
    screen.draw([...composed.rows, ...extra], composed.cursorRow, composed.cursorColumn,
      context?.kind === "conversation" ? 0 : undefined);
  };

  const hist = createComposerHistory({
    bufferText: () => buf.text(),

    setBuffer: (text) => {
      buf.clear();
      buf.insert(text);
    },

    draw,
    submit: () => submit(),
  });

  const pasteOps = { buffer: buf, submit: () => submit() };

  const submit = (): void => {
    // The buffer may never have been drawn (a burst the Enter itself flushed),
    // so echo what is there before sending it — a submission that appears on
    // screen only as its answer would be a submission nobody saw.
    commandMenu.hide(buf.text());
    // During a turn the painter owns the caret, including the follow-up field.
    // Clearing or resetting it here would start the next frame halfway down the old one.
    if (live()) {
      if (context === undefined) {
        draw();
        io.write("\r\n");
        screen.reset();
      } else {
        screen.clear();
        screen.commit(submittedRows(buf.text(), io.columns(), paint));
      }
    }
    const expanded = buf.expandPlaceholders(buf.text()).replace(/\n$/, "");

    buf.clear();
    buf.clearPasted();
    hist.endSearch();
    hist.remember(expanded);
    const resolve = composing;

    composing = undefined;

    context = undefined;

    if (resolve !== undefined) {
      resolve(expanded);
    } else if (onCaptureLine !== undefined) {
      onCaptureLine(expanded);
    } else {
      pending.push(expanded);
    }
  };

  const endCompose = (line: string | undefined): void => {
    const resolve = composing;
    composing = undefined;
    buf.clear();
    hist.endSearch();
    resolve?.(line);
  };

  const applyBound = createActionDispatch(bindings, {
    buffer: buf,
    history: hist,
    submit: () => submit(),
    editor: () => void openInEditor(),
    defaultKey: (event) => applyComposerKey(event, { buffer: buf, history: hist, menu: commandMenu, submit }),
    now,
  });

  keys.onResize?.(draw);
  keys.start((chunk) => {
    if (stopped || loans > 0) {
      return;
    }

    const atMs = now();

    cancelFlush?.();
    cancelFlush = undefined;

    for (const event of decoder.push(chunk)) {
      if (event.kind !== "ctrl" || event.name !== "c" || panel !== undefined) options.onOrdinaryKey?.();

      if (panel !== undefined) {
        const step = panel.model.key(event);
        if (step.kind === "done") {
          const resolve = panel.resolve;
          panel = undefined;
          screen.clear();
          resolve(step.id);
        }

        continue;
      }

      if (event.kind === "char" && hist.searching()) {
        // While searching, what the person types is the query, not the line.
        hist.key(event);
        continue;
      }

      if (event.kind === "char") {
        // Typed characters go through the burst machine: a fast run of them
        // that a terminal never announced is how a paste looks without
        // bracketed paste.
        applyBurstDecisions(burst.char(event.text, atMs), pasteOps);
      } else if (event.kind === "enter") {
        if (hist.searching()) {
          hist.key(event);
          continue;
        }

        if (commands().length > 0) {
          applyBurstDecisions(burst.flush(), pasteOps);
          const selected = commandMenu.selected(buf.text());
          if (selected !== undefined && selected.name !== buf.text()) {
            buf.clear();
            buf.insert(selected.name + (selected.arg?.startsWith("<") === true ? " " : ""));
            commandMenu.hide(buf.text());
            if (selected.arg?.startsWith("<") !== true) submit();
            continue;
          }
        }

        applyBurstEnter(burst.enter(atMs), pasteOps);
      } else {
        // A control or navigation key ends any burst in progress first: the
        // chars it holds belong in the buffer before the key edits it — and
        // before Ctrl-C wipes it.
        applyBurstDecisions(burst.flush(), pasteOps);

        if (commands().length > 0 && (event.kind === "up" || event.kind === "down")) {
          commandMenu.move(buf.text(), event.kind === "up" ? -1 : 1);
          continue;
        }

        // Ctrl-C / Ctrl-D belong to the shell before the table.
        if (shellKey(event)) {
          continue;
        }

        if (hist.searching()) {
          hist.key(event);
          continue;
        }

        applyBound(event);
      }
    }

    draw();

    if (panel === undefined) {
      cancelFlush = schedule(() => {
        cancelFlush = undefined;
        if (stopped || loans > 0) return;
        applyBurstDecisions(burst.flush(), pasteOps);
        draw();
      }, options.platform === "win32" ? 60 : 10);
    }
  });

  const controlInterrupt = (): void => {
    const action = options.onInterrupt?.() ?? { kind: "none" as const };
    if (action.kind === "clear_input") {
      buf.clear();
      screen.clear();
      screen.commit(`${action.note}\n`);
      draw();
    }
  };

  const openInEditor = async (): Promise<void> => {
    const edit = options.editInEditor;
    if (edit === undefined) {
      return;
    }

    const edited = await borrowTerminalDuring(async () => {
      if (live()) screen.clear();
      return edit(buf.expandPlaceholders(buf.text()));
    });
    if (edited !== undefined) {
      buf.clear();
      buf.insert(edited.replace(/\n$/, ""));
    }

    draw();
  };

  return {
    captureView: () => onCaptureLine === undefined ? undefined : {
      text: buf.text(), cursor: buf.cursor(), prompt: "追加 › ", footer: hist.footer(),
    },

    choose(request) {
      if (panel !== undefined || composing !== undefined) return Promise.reject(new Error("terminal_selector_busy"));

      cancelFlush?.();
      applyBurstDecisions(burst.flush(), pasteOps);

      return new Promise(resolve => {
        panel = { model: createChoice(request), resolve };
        draw();
      });
    },

    compose(nextPrompt, nextContext) {
      prompt = nextPrompt ?? "";
      context = nextContext;

      if (eof) {
        return Promise.resolve(undefined);
      }

      return new Promise<string | undefined>((resolve) => {
        composing = resolve;
        commandMenu.show();
        draw();
      });
    },

    beginCapture(next) {
      onCaptureLine = next;
    },
    endCapture() {
      onCaptureLine = undefined;
    },
    isEof() {
      return eof;
    },
    takePending() {
      return pending.shift();
    },
    async borrowTerminal(read) {
      return borrowTerminalDuring(read);
    },

    stop() {
      stopped = true;
      cancelFlush?.();
      panel?.resolve(undefined);
      panel = undefined;
      endCompose(undefined);
      keys.stop();
    },
  };

  async function borrowTerminalDuring<T>(read: () => Promise<T>): Promise<T> {
    cancelFlush?.();
    applyBurstDecisions(burst.flush(), pasteOps);
    loans++;

    if (loans === 1) keys.suspend();

    try {
      return await read();
    } finally {
      loans--;
      if (!stopped && loans === 0) {
        keys.resume();
        draw();
      }
    }
  }

  // Ctrl-C and Ctrl-D are the two keys whose meaning belongs to the shell, so
  // they are intercepted before the buffer sees them — and they are not
  // rebindable (`keybindings.ts` refuses them at load, this file refuses them
  // at dispatch). Answers whether the key was consumed.
  function shellKey(event: KeyEvent): boolean {
    if (event.kind !== "ctrl") {
      return false;
    }

    if (event.name === "c") {
      controlInterrupt();
      return true;
    }

    if (event.name === "d") {
      if (buf.text().length === 0) {
        eof = true;
        if (live()) screen.clear();
        endCompose(undefined);
      }
      return true;
    }

    return false;
  }
}

function scheduleFlush(flush: () => void, milliseconds: number): () => void {
  const timer = setTimeout(flush, milliseconds);
  timer.unref();
  return () => clearTimeout(timer);
}
