import type { ProviderEvent, ProviderMessage, ProviderRequest } from "../../ports/provider.js";

/** Measured safe body ceiling for developer.amd.com.cn: Microsoft-Azure-Application-Gateway/v2
 * rejects POST bodies over 5 MiB (5,242,880 bytes) with an HTML 403 Forbidden page.
 * `baseBytes` already counts the JSON framing of every message, so a 512 KiB
 * headroom covers the remaining request fields. Keeping the budget at 4.5 MiB
 * instead of 4 MiB lets a single 2.9 MB slide (~3.9 MB base64) ride beside a
 * text-heavy transcript; a 4 MiB budget silently omitted that slide on its own. */
export const AMD_RADEON_SAFE_PAYLOAD_BYTES = 5 * 1024 * 1024 - 512 * 1024;

const IMAGE_PART_WRAPPER_BYTES = 128;

export type HistoricalImagePlan = {
  /** Keys of shape `${messageIndex}:${refIndex}` allowed to hydrate for historical messages. */
  readonly allowedHistoricalKeys: ReadonlySet<string>;
  readonly baseBytes: number;
};

export type HydratedHistoricalSummary = {
  readonly baseBytes: number;
  readonly hydratedCount: number;
  readonly hydratedWireBytes: number;
  readonly oldestHydratedWireBytes: number;
};

export function knownEndpointPayloadLimitBytes(endpoint: string | undefined): number | undefined {
  if (endpoint === undefined || endpoint.length === 0) return undefined;

  try {
    return new URL(endpoint).hostname === "developer.amd.com.cn" ? AMD_RADEON_SAFE_PAYLOAD_BYTES : undefined;
  } catch {
    // Malformed endpoints retain their existing transport validation failure.
    return undefined;
  }
}

export function estimatedImageWireBytes(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4 + IMAGE_PART_WRAPPER_BYTES;
}

export function isPayloadTooLargeEvent(event: ProviderEvent): boolean {
  return event.type === "error"
    && event.phase === "before_headers"
    && event.class === "invalid_request"
    && /^request too large\b/i.test(event.message);
}

function fixedMessageWireBytes(message: ProviderMessage, delivery: "current" | "historical"): number {
  const { attachments, imageReferences, ...plain } = message;
  let bytes = Buffer.byteLength(JSON.stringify(plain), "utf8");

  for (const attachment of attachments ?? []) {
    bytes += attachment.dataBase64.length + IMAGE_PART_WRAPPER_BYTES;
  }

  if (delivery === "current") {
    for (const reference of imageReferences ?? []) {
      bytes += estimatedImageWireBytes(reference.bytes);
    }
  }

  return bytes;
}

/** A user-authored newest message keeps every image: dropping them would drop
 * the user's words. The synthetic tool-result image carrier is an observation
 * batch and is budgeted newest-image-first like any other observation, so a
 * multi-image tool batch that alone exceeds the payload limit can still be sent. */
export function keepsNewestImages(message: ProviderMessage | undefined): boolean {
  return message !== undefined && message.toolResultImages !== true;
}

/** Select the contiguous newest suffix of budgeted image references that fits
 * within `maxPayloadBytes`. Images on a user-authored newest message are never
 * omitted by this plan. */
export function planHistoricalImageBudget(
  request: ProviderRequest,
  newestIndex: number,
  maxPayloadBytes: number | undefined,
): HistoricalImagePlan {
  let baseBytes = Buffer.byteLength(JSON.stringify({ model: request.model, tools: request.tools }), "utf8");
  const historical: Array<{ readonly key: string; readonly wireBytes: number }> = [];
  const protectNewest = keepsNewestImages(request.messages[newestIndex]);

  for (const [messageIndex, message] of request.messages.entries()) {
    const delivery = messageIndex === newestIndex && protectNewest ? "current" : "historical";
    baseBytes += fixedMessageWireBytes(message, delivery);

    if (delivery === "historical" && message.imageReferences !== undefined) {
      for (const [refIndex, reference] of message.imageReferences.entries()) {
        historical.push({
          key: `${messageIndex}:${refIndex}`,
          wireBytes: estimatedImageWireBytes(reference.bytes),
        });
      }
    }
  }

  const allowed = new Set<string>();
  const available = maxPayloadBytes === undefined ? Number.POSITIVE_INFINITY : Math.max(0, maxPayloadBytes - baseBytes);
  let retainedBytes = 0;

  // Walk newest-to-oldest and break on the first reference that does not fit so
  // retained visual history stays a monotonic recent suffix.
  for (let i = historical.length - 1; i >= 0; i -= 1) {
    const entry = historical[i]!;
    if (retainedBytes + entry.wireBytes > available) break;
    allowed.add(entry.key);
    retainedBytes += entry.wireBytes;
  }

  return {
    allowedHistoricalKeys: allowed,
    baseBytes,
  };
}

/** Strictly reduce the historical image budget after a pre-headers payload
 * rejection, halving actual hydrated image bytes and dropping at least the
 * oldest actually-hydrated image. */
export function nextReducedPayloadLimit(summary: HydratedHistoricalSummary): number | undefined {
  if (summary.hydratedCount === 0) return undefined;

  const targetImageBytes = summary.hydratedCount <= 1
    ? 0
    : Math.min(
        Math.floor(summary.hydratedWireBytes / 2),
        Math.max(0, summary.hydratedWireBytes - summary.oldestHydratedWireBytes),
      );

  return summary.baseBytes + targetImageBytes;
}
