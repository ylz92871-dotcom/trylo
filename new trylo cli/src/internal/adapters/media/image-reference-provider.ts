import { createHash } from "node:crypto";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { ImageReference } from "../../protocol/image-reference.js";
import { isImageReferences } from "../../protocol/image-reference.js";
import type { ProviderImageAttachment } from "../../ports/media.js";
import { MAX_IMAGE_BYTES } from "../../ports/media.js";
import type { ProviderMessage, ProviderPort, ProviderForkOptions } from "../../ports/provider.js";
import { resolveInsideWorkspace } from "../tools/shared/workspace.js";
import { checkImageBytes } from "./image-guard.js";
import type { ImageReferenceAccess } from "../../ports/image-reference-access.js";
import {
  estimatedImageWireBytes,
  isPayloadTooLargeEvent,
  keepsNewestImages,
  knownEndpointPayloadLimitBytes,
  nextReducedPayloadLimit,
  planHistoricalImageBudget,
  type HistoricalImagePlan,
} from "./image-reference-budget.js";

export type ImageReferenceProviderOptions = {
  readonly endpoint?: string;
  /** Funded single-request policies disable automatic pre-headers retries. */
  readonly allowPayloadRetry?: boolean;
};

class ImageReferenceFailure extends Error {
  constructor(readonly code: string) { super(code); }
}

const PAYLOAD_OMITTED_NOTICE = "\n[Historical image snapshot omitted to fit the provider request size limit (historical_image_omitted_payload_limit). The earlier image was not re-attached in this request; continue using available context. Only if needed for the current task, use view_image under current permissions to inspect the current file as a new observation. Do not repeatedly call view_image just to re-attach historical images.]";

/** Rehydrate only the exact workspace bytes validated by view_image. Reading
 * through a bounded handle and real paths prevents a saved reference becoming
 * an arbitrary-file reader. Bytes never enter the journal or diagnostics.
 */
async function loadImage(root: string, reference: ImageReference, signal: AbortSignal, access?: ImageReferenceAccess): Promise<ProviderImageAttachment> {
  const approvedPath = access?.resolve(reference);
  const resolved = approvedPath === undefined ? resolveInsideWorkspace(root, reference.path) : { ok: true as const, absolutePath: approvedPath };
  if (!resolved.ok) throw new ImageReferenceFailure(access === undefined ? "image_reference_outside_workspace" : "image_reference_approval_required");

  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(resolved.absolutePath)]);
  const within = relative(realRoot, realFile);
  if (approvedPath === undefined && (isAbsolute(within) || within === ".." || within.startsWith("../") || within.startsWith("..\\"))) {
    throw new ImageReferenceFailure("image_reference_outside_workspace");
  }

  const handle = await open(realFile, "r");

  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== reference.bytes || stat.size > MAX_IMAGE_BYTES) throw new ImageReferenceFailure("image_reference_changed");

    signal.throwIfAborted();
    const bytes = Buffer.alloc(reference.bytes + 1);
    let read = 0;

    while (read < bytes.length) {
      signal.throwIfAborted();
      const step = await handle.read(bytes, read, bytes.length - read, read);
      if (step.bytesRead === 0) break;
      read += step.bytesRead;
    }

    const content = bytes.subarray(0, read);
    if (read !== reference.bytes || createHash("sha256").update(content).digest("hex") !== reference.sha256) {
      throw new ImageReferenceFailure("image_reference_changed");
    }

    const validated = checkImageBytes({ bytes: content, path: reference.path });
    if (!validated.ok) throw new ImageReferenceFailure("image_reference_invalid");

    return { ...validated.attachment, detail: reference.detail };
  } finally {
    await handle.close();
  }
}

function historicalFailure(error: unknown): string | undefined {
  if (error instanceof ImageReferenceFailure && (error.code === "image_reference_approval_required" || error.code === "image_reference_outside_workspace")) return "image_reference_approval_required";
  if (error instanceof ImageReferenceFailure && error.code === "image_reference_changed") return error.code;
  if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "EACCES")) return "image_reference_unavailable";
  return undefined;
}

type HydrateMessageResult = {
  readonly message: ProviderMessage;
  readonly hydratedHistoricalCount: number;
  readonly hydratedHistoricalWireBytes: number;
  readonly firstHydratedHistoricalWireBytes: number | undefined;
};

async function hydrate(
  root: string,
  message: ProviderMessage,
  messageIndex: number,
  signal: AbortSignal,
  delivery: "current" | "historical",
  plan: HistoricalImagePlan,
  access?: ImageReferenceAccess,
): Promise<HydrateMessageResult> {
  if (message.imageReferences === undefined) {
    return { message, hydratedHistoricalCount: 0, hydratedHistoricalWireBytes: 0, firstHydratedHistoricalWireBytes: undefined };
  }

  if (!isImageReferences(message.imageReferences)) throw new ImageReferenceFailure("image_reference_invalid");

  const attachments = [...message.attachments ?? []];
  const missing = new Set<string>();
  let omittedForPayload = false;
  let hydratedHistoricalCount = 0;
  let hydratedHistoricalWireBytes = 0;
  let firstHydratedHistoricalWireBytes: number | undefined;

  for (const [refIndex, reference] of message.imageReferences.entries()) {
    if (delivery === "historical" && !plan.allowedHistoricalKeys.has(`${messageIndex}:${refIndex}`)) {
      omittedForPayload = true;
      continue;
    }

    try {
      attachments.push(await loadImage(root, reference, signal, access));
      if (delivery === "historical") {
        const wireBytes = estimatedImageWireBytes(reference.bytes);
        hydratedHistoricalCount += 1;
        hydratedHistoricalWireBytes += wireBytes;
        if (firstHydratedHistoricalWireBytes === undefined) firstHydratedHistoricalWireBytes = wireBytes;
      }
    } catch (error) {
      const code = historicalFailure(error);
      if (delivery === "current" || signal.aborted || code === undefined) throw error;
      missing.add(code);
    }
  }

  const { imageReferences: _references, ...plain } = message;
  // This is model context about an earlier version, not a per-turn UI warning.
  // A fresh observation cannot stand in for a snapshot whose bytes are unknown.
  const unavailableNotice = missing.size === 0 ? "" : `\n[Historical image snapshot unavailable (${[...missing].join(", ")}). The earlier image version could not be reloaded; this does not prove the current file is missing. The current file is not the historical snapshot. Continue using available context. Only if needed for the current task, use view_image under current permissions to inspect the current file as a new observation. Do not repeatedly call view_image just to repair unavailable history, and do not present current bytes as the earlier snapshot.]`;
  const payloadNotice = omittedForPayload ? PAYLOAD_OMITTED_NOTICE : "";

  return {
    message: { ...plain, content: plain.content + unavailableNotice + payloadNotice, ...(attachments.length === 0 ? {} : { attachments }) },
    hydratedHistoricalCount,
    hydratedHistoricalWireBytes,
    firstHydratedHistoricalWireBytes,
  };
}

/** Composition-only adapter: all wire families receive their existing image
 * attachment contract. Text-only requests and native continuation ownership
 * remain with the underlying provider.
 */
export function withImageReferences(
  provider: ProviderPort,
  workspaceRoot: string,
  access?: ImageReferenceAccess,
  options?: ImageReferenceProviderOptions,
): ProviderPort {
  const allowPayloadRetry = options?.allowPayloadRetry !== false;
  let maxPayloadBytes = knownEndpointPayloadLimitBytes(options?.endpoint);

  return {
    ...(provider.inputBindingDigest === undefined ? {} : { inputBindingDigest: request => provider.inputBindingDigest!(request) }),
    ...(provider.prepareRequest === undefined ? {} : { prepareRequest: (request, signal) => provider.prepareRequest!(request, signal) }),
    ...(provider.fork === undefined ? {} : {
      fork: (messages: ReadonlyArray<ProviderMessage> | undefined, forkOptions?: ProviderForkOptions) =>
        withImageReferences(provider.fork!(messages, forkOptions), workspaceRoot, access, options),
    }),
    ...(provider.continuation === undefined ? {} : { continuation: provider.continuation }),
    ...(provider.responseFormats === undefined ? {} : { responseFormats: provider.responseFormats }),
    async *stream(request, signal) {
      let newest = request.messages.length - 1;
      while (request.messages[newest]?.role === "system") newest--;
      const protectNewest = keepsNewestImages(request.messages[newest]);

      // Strict monotonic bound: each reactive retry must hydrate fewer historical images.
      let lastAttemptHydratedCount = Number.POSITIVE_INFINITY;

      for (;;) {
        const plan = planHistoricalImageBudget(request, newest, maxPayloadBytes);
        let messages: ProviderMessage[];
        let hydratedHistoricalCount = 0;
        let hydratedHistoricalWireBytes = 0;
        let oldestHydratedWireBytes = 0;

        try {
          messages = [];

          for (const [index, message] of request.messages.entries()) {
            const hydrated = await hydrate(workspaceRoot, message, index, signal,
              index === newest && protectNewest ? "current" : "historical", plan, access);
            messages.push(hydrated.message);
            if (hydrated.firstHydratedHistoricalWireBytes !== undefined && hydratedHistoricalCount === 0) {
              oldestHydratedWireBytes = hydrated.firstHydratedHistoricalWireBytes;
            }
            hydratedHistoricalCount += hydrated.hydratedHistoricalCount;
            hydratedHistoricalWireBytes += hydrated.hydratedHistoricalWireBytes;
          }
        } catch (error) {
          yield { type: "error", class: signal.aborted ? "cancelled" : "invalid_request", retryable: false,
            phase: "before_headers", message: error instanceof ImageReferenceFailure ? error.code : "image_reference_unavailable" };
          return;
        }

        let sawNonError = false;
        let retryWithSmallerBudget = false;

        for await (const event of provider.stream({ ...request, messages }, signal)) {
          if (
            !sawNonError
            && allowPayloadRetry
            && !signal.aborted
            && hydratedHistoricalCount > 0
            && hydratedHistoricalCount < lastAttemptHydratedCount
            && isPayloadTooLargeEvent(event)
          ) {
            const reduced = nextReducedPayloadLimit({
              baseBytes: plan.baseBytes,
              hydratedCount: hydratedHistoricalCount,
              hydratedWireBytes: hydratedHistoricalWireBytes,
              oldestHydratedWireBytes,
            });
            if (reduced !== undefined) {
              lastAttemptHydratedCount = hydratedHistoricalCount;
              maxPayloadBytes = maxPayloadBytes === undefined ? reduced : Math.min(maxPayloadBytes, reduced);
              retryWithSmallerBudget = true;
              break;
            }
          }

          if (event.type !== "error") sawNonError = true;
          yield event;
        }

        if (!retryWithSmallerBudget) return;
      }
    },
  };
}
