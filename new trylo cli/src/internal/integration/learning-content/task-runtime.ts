import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";
import type { ProviderPort } from "../../ports/provider.js";
import { contentHashOf, sha256Hex } from "../../learning/control/hash.js";
import { mergeContentBatches } from "../../learning/central/content/material.js";
import { createLearningContentService } from "./service.js";
import { readSessionContent, sessionContentRecordView, sessionSourceAddressesForIssue } from "./sources/session.js";
import { sessionRecordOrigin } from "./sources/session-decode.js";
import { sessionSourceAddressCatalogForIssue, skillTaskSessionAddress } from "./sources/session-issue-address.js";
import { contentSubsystem } from "./sources/artifact.js";
import { createAutomaticBoardContentSource } from "./sources/board.js";
import { readAutomaticContentFeedback } from "./sources/feedback-automatic.js";
import { recordContentContextDelivery } from "./sources/adoption-receipt.js";
import { buildTaskContentReference, withTaskContentReference, type TaskContentReference } from "./task-reference.js";
import type { ContentPreparationDegradation, NormalTaskContentOptions, NormalTaskContentPrepared,
  NormalTaskContentRuntime } from "./task-runtime-contract.js";
import type { ContentMaterialSource } from "../../learning/central/content/material-contract.js";
import { createTaskSourcePageReader } from "./task-source-pages.js";
import { readDomainFeedbackMaterial } from "./sources/domain-feedback.js";
import { contentAdmissionForIssue } from "./admission.js";
import { createCentralAdvisorySourceAccess } from "./sources/advisory-access.js";
import type { TaskCentralAdvisory } from "./sources/native-central-advisory.js";
import { recordAdvisoryUseReport } from "./sources/advisory-receipt.js";
import { createAdvisoryFeedbackRefresh } from "./advisory-feedback-refresh.js";

/** Ordinary task/session source composition. No provider calls, scheduling loop, grants or assets are minted. */
export function createNormalTaskContentRuntime(options: NormalTaskContentOptions): NormalTaskContentRuntime & {
  referenceForTask(maximumChars: number, signal: AbortSignal): Promise<{ readonly ok: true; readonly value: TaskContentReference | undefined;
    readonly degradations?: readonly ContentPreparationDegradation[] }
    | { readonly ok: false; readonly reason: string }>;
  withProvider(provider: ProviderPort, reference: TaskContentReference | undefined): ProviderPort;
  withAutomaticReferences(provider: ProviderPort, maximumChars: number): ProviderPort;
  readAdvisory(input: { readonly ref: string; readonly version?: string; readonly start?: number; readonly maximumChars?: number }, signal: AbortSignal):
    Promise<{ readonly ok: true; readonly advisoryRead: { readonly ref: string; readonly version: string; readonly start: number;
      readonly end: number; readonly totalChars: number; readonly sourceHash: string; readonly text: string } }
      | { readonly ok: false; readonly reason: string }>;
  reportAdvisory(input: { readonly toolCallId: string; readonly ref: string; readonly version: string;
    readonly change: string; readonly reason: string }, signal: AbortSignal): ReturnType<typeof recordAdvisoryUseReport>;
  refreshAdvisoryFeedback(signal: AbortSignal): ReturnType<ReturnType<typeof createAdvisoryFeedbackRefresh>>;
} {
  const board = createBoardReader(options.boardRoot);
  const service = createLearningContentService(options);
  const refreshAdvisoryFeedback = createAdvisoryFeedbackRefresh(options);
  const sourceReaders = new Map<string, ReturnType<typeof createTaskSourcePageReader>>();
  let latestReader: ReturnType<typeof createTaskSourcePageReader> | undefined;
  let frozenAdvisories: readonly TaskCentralAdvisory[] = [];
  const runtime: NormalTaskContentRuntime & {
    prepare(input: { readonly issueId?: string }, signal: AbortSignal, purpose: "automatic"): Promise<NormalTaskContentPrepared>;
  } = {
    identity: { boardRoot: options.boardRoot, scope: options.scope, domain: options.domain, sessionId: options.sessionId, turnId: options.turnId },
    currentAdmission: (issueId, signal) => contentAdmissionForIssue({ boardRoot: options.boardRoot, scope: options.scope,
      domain: options.domain, issueId, enabled: options.enabled, signal,
      sessionSource: { session: options.session, sessionId: options.sessionId,
        ...(options.secrets === undefined ? {} : { secrets: options.secrets }) },
      ...(options.domainFeedback === undefined ? {} : { domainFeedback: options.domainFeedback }) }),

    async prepare(input, signal, purpose: "research" | "automatic" = "research"): Promise<NormalTaskContentPrepared> {
      if (!options.enabled()) return { ok: false, reason: "collect_disabled" };

      if (signal.aborted) return { ok: false, reason: "content_material_cancelled" };

      // Reuse these captured Board and session views throughout packet preparation.
      const [loadedRead, sessionRead] = await Promise.allSettled([board.load(), options.session.readRecords()]);

      if (loadedRead.status === "rejected" || sessionRead.status === "rejected") return { ok: false, reason: "content_material_unavailable" };

      const loaded = loadedRead.value, records = sessionRead.value;
      if (!loaded.ok) return { ok: false, reason: loaded.reason };

      if (!records.ok) return { ok: false, reason: records.code };

      if (!options.enabled()) return { ok: false, reason: "collect_disabled" };

      const source = await readSessionContent({ session: { readRecords: async () => records }, sessionId: options.sessionId,
        turnId: options.turnId, scope: options.scope, subsystem: contentSubsystem(options.domain), enabled: options.enabled,
        maximumChars: 24000,
        ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
        ...(options.lookupSession === undefined ? {} : { lookupSession: options.lookupSession }),
        ...(options.lookupSessionsForTask === undefined ? {} : { lookupSessionsForTask: options.lookupSessionsForTask }),
        ...(options.excludeToolNames === undefined ? {} : { excludeToolNames: options.excludeToolNames }) }, signal);
      if (!source.ok) return source;

      // The bounded session preview may contain only a leading chunk. Local matching
      // can use the same redacted user views without widening the semantic port.
      const partial = source.value.coverage.requiredUserTransport !== undefined
        || source.value.batch.requirements.some(row => row.id.includes(":chunk:"));
      const taskPurpose = purpose === "automatic" && !options.recall && partial
        ? records.view.records.filter(row => row.turnId === options.turnId && row.sequence <= source.value.coverage.observedThrough
            && sessionRecordOrigin(row) === "user_statement")
          .map(row => sessionContentRecordView(row, options.scope, options.secrets, options.excludeToolNames)?.record.text)
          .filter(Boolean).join("\n")
        : source.value.taskPurpose;
      const references = createAutomaticBoardContentSource({ board: { load: async () => loaded }, scope: options.scope,
        domain: options.domain, taskPurpose, enabled: options.enabled, purpose,
        ...(purpose === "automatic" && !options.recall ? {} : { maximumChars: 12000 }),
        ...(options.recall === undefined ? {} : { recall: options.recall }),
        advisoryAccess: createCentralAdvisorySourceAccess({ board: loaded.state, scope: options.scope,
          sessionSource: source.value.source, enabled: options.enabled,
          ...(options.nativeAccess === undefined ? {} : { nativeAccess: options.nativeAccess }) }),
        nativeAccess: { ...options.nativeAccess, inspectionIssueIds: [...(options.nativeAccess?.inspectionIssueIds ?? []),
          ...(input.issueId === undefined ? [] : [input.issueId])] } });
      const recalled = await references.readTaskReferences(signal);
      if (!recalled.ok) return recalled;

      const selected = new Set(recalled.value.coverage.selectedCandidates);
      const artifacts = recalled.value.mappings.filter(row => selected.has(`asset:${row.ref}`) || row.contentFactIds.some(id => selected.has(id)))
        .map(row => ({ id: row.ref, version: row.version }));
      const feedback = await readAutomaticContentFeedback({ board: loaded.state, view: records.view, scope: options.scope,
        domain: options.domain, sessionId: options.sessionId, enabled: options.enabled, signal,
        ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
        materialArtifactRefs: artifacts, materialMaximumChars: 10000,
        ...(input.issueId === undefined ? {} : { issueId: input.issueId }) });
      if (!feedback.ok && (feedback.reason === "content_material_cancelled" || feedback.reason === "collect_disabled")) return feedback;

      // Feedback is supplementary evidence. A failed read must not discard the
      // references that were already recalled; carry it as a degradation instead.
      const feedbackMaterial = feedback.ok ? feedback.value : undefined;
      const degradations: ContentPreparationDegradation[] = feedback.ok ? []
        : [{ component: "feedback", reason: feedback.reason }];

      const issueIds = [...new Set([...(input.issueId === undefined ? [] : [input.issueId]),
        ...recalled.value.batch.materials.flatMap(material => material.links.issueIds),
        ...(feedbackMaterial?.batch.materials.flatMap(material => material.links.issueIds) ?? [])])];
      const domainFeedback = options.domainFeedback === undefined ? undefined : await readDomainFeedbackMaterial({
        domainFeedback: options.domainFeedback, board: loaded.state, issueIds, scope: options.scope, domain: options.domain,
        signal, maximumChars: 12000, ...(options.secrets === undefined ? {} : { secrets: options.secrets }) });
      if (domainFeedback !== undefined && !domainFeedback.ok) return domainFeedback;

      const domainMaterial = domainFeedback?.ok ? domainFeedback.value : undefined;
      // Keep the packet linked to the exact readers that supplied its source pages.
      const pages = createTaskSourcePageReader({ session: source.value.source, board: references,
        feedback: feedbackMaterial ?? { readMaterial: () => ({ ok: false, reason: "content_feedback_material_missing" as const }) },
        ...(domainMaterial === undefined ? {} : { domainFeedback: domainMaterial }) });

      latestReader = pages;
      const seed = mergeContentBatches([source.value.batch, recalled.value.batch,
        ...(feedbackMaterial === undefined ? [] : [feedbackMaterial.batch]),
        ...(domainMaterial === undefined ? [] : [domainMaterial.batch])]);
      if (!seed.ok) return seed;

      const composed: ContentMaterialSource = { async retrieve(query, cancellation) {
        const session = await source.value.source.retrieve(query, cancellation);
        if (!session.ok) return session;
        const related = await references.retrieve(query, cancellation);
        if (!related.ok) return related;
        return mergeContentBatches([session.value, related.value]);
      } };
      const originalIssue = input.issueId === undefined ? undefined : loaded.state.learningIssues?.find(issue => issue.scope === options.scope && issue.issueId === input.issueId);
      const requestedRefs = originalIssue === undefined ? [] : sessionSourceAddressesForIssue(originalIssue, loaded.state);
      const packet = await service.prepare({ ...seed.value, requestedRefs,
        ...(input.issueId === undefined ? {} : { issueId: input.issueId }) }, signal, purpose === "automatic" ? "selected_only" : composed);
      if (packet.ok) {
        sourceReaders.set(packet.value.packetId, pages);
        if (sourceReaders.size > 32) sourceReaders.delete(sourceReaders.keys().next().value!);
      }

      return packet.ok ? { ok: true, value: { packet: packet.value, coverage: { session: source.value.coverage,
        references: recalled.value.coverage, ...(domainMaterial === undefined ? {} : { domainFeedback: domainMaterial.coverage }) },
        ...(recalled.value.advisories === undefined ? {} : { advisories: recalled.value.advisories }),
        ...(recalled.value.advisoryCatalog === undefined ? {} : { advisoryCatalog: recalled.value.advisoryCatalog }),
        ...(degradations.length === 0 ? {} : { degradations }) } } : packet;
    },

    async publish(packet, output, expectedWriteRevision) {
      const loaded = await board.load();
      if (!loaded.ok) return { status: "rejected", reason: loaded.reason };
      return service.publish(packet, output, expectedWriteRevision ?? loaded.state.sequence);
    },

    async readMaterial(input, signal) {
      if (!options.enabled()) return { ok: false, reason: "collect_disabled" };

      if (signal.aborted) return { ok: false, reason: "content_cancelled" };

      if (input.packet.scope !== options.scope || input.packet.domain !== options.domain) return { ok: false, reason: "content_owner_mismatch" };

      let pages = sourceReaders.get(input.packet.packetId);
      if (pages === undefined) {
        const refreshed = await runtime.prepare(input.packet.focus === undefined ? {} : { issueId: input.packet.focus.issueId }, signal);
        if (!refreshed.ok && refreshed.reason !== "content_material_capacity") return refreshed;
        pages = refreshed.ok ? sourceReaders.get(refreshed.value.packet.packetId) : latestReader;
      }

      if (pages === undefined) return { ok: false, reason: "content_material_unavailable" };

      const source = skillTaskSessionAddress(input.packet.focus, input.evidenceRef);
      const page = await pages.read(source ?? input.evidenceRef, signal, input.start, input.maximumChars);
      const focus = input.packet.focus;
      if (page.ok && page.value.owner === "board" && input.packet.domain === "skill" && focus !== undefined
        && (page.value.originalSource?.ref ?? page.value.originalRef) === input.evidenceRef
        && sessionSourceAddressCatalogForIssue(focus).ref === input.evidenceRef) {
        return { ...page, navigation: { kind: "issue_source_catalog" } };
      }
      return page.ok && source !== undefined ? { ...page, value: { ...page.value, ref: input.evidenceRef } } : page;
    },
  };

  async function referenceForTask(maximumChars: number, signal: AbortSignal) {
      const prepared = await runtime.prepare({}, signal, "automatic");
      if (!prepared.ok) return prepared;

      if (!options.enabled()) return { ok: false as const, reason: "collect_disabled" };

      frozenAdvisories = prepared.value.advisoryCatalog ?? [];
      if (!prepared.value.coverage.references.selectedCandidates.length && !frozenAdvisories.length) {
        return { ok: true as const, value: undefined,
          ...(prepared.value.degradations === undefined ? {} : { degradations: prepared.value.degradations }) };
      }
      const archive = await service.read(), packet = prepared.value.packet;
      const refs = archive.records.filter(record => packet.records.some(row => row.runId === record.factId)).map(record => ({
        contentFactId: record.factId, processId: record.output.processId,
        questionRefs: packet.records.filter(row => row.runId === record.factId && row.ref.startsWith("content-question:")).map(row => row.ref),
        answerRefs: packet.records.filter(row => row.runId === record.factId && row.ref.startsWith("content-answer:")).map(row => row.ref),
      }));

      return { ok: true as const, value: buildTaskContentReference(packet, { ...runtime.identity, maximumChars, refs,
        ...(prepared.value.advisories === undefined ? {} : { advisories: prepared.value.advisories }),
        ...(prepared.value.advisoryCatalog === undefined ? {} : { advisoryCatalog: prepared.value.advisoryCatalog }) }),
        ...(prepared.value.degradations === undefined ? {} : { degradations: prepared.value.degradations }) };
  }

  function withProvider(provider: ProviderPort, reference: TaskContentReference | undefined): ProviderPort {
      return withTaskContentReference(provider, reference, { enabled: options.enabled, async delivered(input) {
        if (input.reference.refs.length + input.reference.artifactRefs.length + (input.reference.advisoryRefs?.length ?? 0) === 0) return { ok: true };

        if (input.reference.advisoryRefs?.some(ref => !frozenAdvisories.some(row => row.ref === ref.ref && row.version === ref.version))) {
          return { ok: false, reason: "advisory_delivery_not_in_frozen_source" };
        }

        const written = await recordContentContextDelivery({ session: options.session, sessionId: options.sessionId, turnId: options.turnId,
          attemptId: input.attemptId, refs: input.reference.refs, artifactRefs: input.reference.artifactRefs,
          ...(input.reference.advisoryRefs === undefined ? {} : { advisoryRefs: input.reference.advisoryRefs }),
          materialHash: sha256Hex(input.reference.text), now: options.now });

        return written.status === "recorded" ? { ok: true } : { ok: false, reason: written.reason };
      } });
  }

  return { ...runtime, referenceForTask, withProvider, refreshAdvisoryFeedback,

    async readAdvisory(input, signal) {
      if (!options.enabled() || signal.aborted) return { ok: false, reason: "advisory_read_cancelled" };

      const source = frozenAdvisories.find(row => input.version === undefined ? row.ref === input.ref || row.version === input.ref
        : row.ref === input.ref && row.version === input.version);
      if (source === undefined) return { ok: false, reason: "advisory_not_in_current_handoff" };

      const start = input.start ?? 0, maximumChars = input.maximumChars ?? 4096;
      if (!Number.isSafeInteger(start) || start < 0 || start > source.text.length || !Number.isSafeInteger(maximumChars)
        || maximumChars < 1 || maximumChars > 8192) return { ok: false, reason: "advisory_read_range_invalid" };

      let end = Math.min(source.text.length, start + maximumChars);
      const point = source.text.charCodeAt(end);
      if (end < source.text.length && point >= 0xdc00 && point <= 0xdfff) end -= 1;

      return { ok: true, advisoryRead: { ref: source.ref, version: source.version, start, end,
        totalChars: source.text.length, sourceHash: contentHashOf(source.text), text: source.text.slice(start, end) } };
    },

    reportAdvisory: (input, signal) => !options.enabled() ? Promise.resolve({ status: "rejected" as const, reason: "collect_disabled" })
      : recordAdvisoryUseReport({ session: options.session, sessionId: options.sessionId, turnId: options.turnId,
        toolCallId: input.toolCallId, advisory: { ref: input.ref, version: input.version }, change: input.change,
        reason: input.reason, now: options.now }, signal),

    /** Resolve only after the normal runner has journalled its current input, immediately before send. */
    withAutomaticReferences(provider, maximumChars) {
      // One boundary per user input. Tool iterations reuse the same outcome, including
      // a failed read, so one turn cannot turn the same source problem into a warning storm.
      let boundary: { readonly userInputHash: string; readonly value: TaskContentReference | undefined;
        readonly failure?: string; readonly degradations?: readonly ContentPreparationDegradation[] } | undefined;
      return { ...provider, ...(provider.fork === undefined ? {} : { fork: provider.fork.bind(provider) }),

        async *stream(request, signal) {
          if (!options.enabled() || signal.aborted) {
            yield* provider.stream(request, signal);
            return;
          }

          // Keep a task's reference set stable through tool iterations. Otherwise delivery receipts
          // would recursively become new reference material. New user input starts a fresh boundary.
          const userInputHash = contentHashOf(request.messages.filter(message => message.role === "user"));
          const cached = boundary?.userInputHash === userInputHash ? boundary : undefined;

          if (cached !== undefined) {
            yield* withProvider(provider, cached.failure === undefined ? cached.value : undefined).stream(request, signal);
            return;
          }

          let computed: Awaited<ReturnType<typeof referenceForTask>>;

          try {
            computed = await referenceForTask(maximumChars, signal);
          }
          catch { computed = { ok: false as const, reason: "content_reference_source_unavailable" }; }

          boundary = computed.ok ? { userInputHash, value: computed.value,
            ...(computed.degradations === undefined ? {} : { degradations: computed.degradations }) }
            : { userInputHash, value: undefined, failure: computed.reason };

          if (!computed.ok) yield { type: "warning", code: "content_reference_unavailable",
            message: `Prior learning references are unavailable for this turn (${computed.reason}); ordinary execution can continue.` };
          else if (computed.degradations !== undefined && computed.degradations.length > 0) yield { type: "warning", code: "content_reference_degraded",
            message: computed.value === undefined
              ? `Learning evidence is incomplete for this turn (${computed.degradations.map(item => `${item.component}: ${item.reason}`).join(", ")}); ordinary execution can continue.`
              : `Learning reference is partial for this turn (${computed.degradations.map(item => `${item.component}: ${item.reason}`).join(", ")}); recalled material was not discarded.` };

          yield* withProvider(provider, computed.ok ? computed.value : undefined).stream(request, signal);
        } };
    },
  };
}
