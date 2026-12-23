/** Reserve the first nonempty body chunk before publishing a provider stream. */
export async function openAiBodyStart(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array> | undefined> {
  if (body === null) return undefined;

  const reader = body.getReader();
  const onAbort = (): void => {
    void reader.cancel(signal.reason).catch(() => {
      // An errored transport already owns and reports the read failure.
    });
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  let handedOff = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (signal.aborted || chunk.done) return undefined;
      if (chunk.value.byteLength === 0) continue;

      const stream = startBody(reader, chunk.value);
      handedOff = true;
      return stream;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!handedOff) reader.releaseLock();
  }
}

function startBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  first: Uint8Array,
): ReadableStream<Uint8Array> {
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(first);
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (cancelled) return;
        if (next.done) {
          controller.close();
          reader.releaseLock();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        if (!cancelled) {
          reader.releaseLock();
          controller.error(error);
        }
      }
    },
    async cancel(reason) {
      cancelled = true;
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  }, { highWaterMark: 0 });
}
