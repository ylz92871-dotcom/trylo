import { expect, it, vi } from 'vitest'
import { IncompleteTeamOutputError, RecoveredTeamOutput } from './recovered-team-output'
import { persistedConversationRecoveryRun } from './recovery-output-selection'
import type { ProcessService, RecoverableProcess, RetainedProcessOutput } from '../host-adapter/process-service'
vi.mock('../host-adapter/index', () => ({ hostAdapter: { process: { send: vi.fn() } } }))

it('does not treat an expired raw log as missing output for the matching durably settled run', async () => {
  const process: RecoverableProcess = { id: 'p', pid: 1, projectKey: 'project', conversationId: 'chat',
    identity: { kind: 'conversation', runId: 'run', turnId: 'turn' } }
  const readOutput = vi.fn().mockRejectedValue(new Error('Expired retained log'))
  const port: ProcessService = { spawn: vi.fn(), send: vi.fn(), stop: vi.fn(), closeInput: vi.fn(), list: vi.fn().mockResolvedValue([]),
    recoveryList: vi.fn().mockResolvedValue([process]), readOutput }
  const recovery = new RecoveredTeamOutput(() => port, vi.fn(), vi.fn(), vi.fn())
  const result = await recovery.readConversation('project', 'chat', ['turn'], { runId: 'run', turnId: 'turn', settled: true })
  expect(result).toBeNull()
  expect(readOutput).not.toHaveBeenCalled()
})

it('keeps the real recovery check when the matching root is still alive', async () => {
  const process: RecoverableProcess = { id: 'live', pid: 1, projectKey: 'project', conversationId: 'chat',
    identity: { kind: 'conversation', runId: 'run', turnId: 'turn' } }
  const readOutput = vi.fn().mockRejectedValue(new Error('Current live output is unavailable'))
  const port: ProcessService = { spawn: vi.fn(), send: vi.fn(), stop: vi.fn(), closeInput: vi.fn(),
    list: vi.fn().mockResolvedValue([process]), recoveryList: vi.fn().mockResolvedValue([process]), readOutput }
  const recovery = new RecoveredTeamOutput(() => port, vi.fn(), vi.fn(), vi.fn())
  await expect(recovery.readConversation('project', 'chat', ['turn'], { runId: 'run', turnId: 'turn', settled: true }))
    .rejects.toThrow('Current live output is unavailable')
  expect(readOutput).toHaveBeenCalledOnce()
})

it('recognizes a durably settled Work result by the controller run id recorded by the projector', async () => {
  const runId = 'run-work-chat:abc:1'
  const process: RecoverableProcess = { id: 'p', pid: 1, projectKey: 'project', conversationId: 'chat',
    identity: { kind: 'conversation', runId, turnId: 'user-turn' } }
  const readOutput = vi.fn().mockRejectedValue(new Error('Expired retained log'))
  const port: ProcessService = { spawn: vi.fn(), send: vi.fn(), stop: vi.fn(), closeInput: vi.fn(), list: vi.fn().mockResolvedValue([]),
    recoveryList: vi.fn().mockResolvedValue([process]), readOutput }
  const recovery = new RecoveredTeamOutput(() => port, vi.fn(), vi.fn(), vi.fn())
  const expected = persistedConversationRecoveryRun({
    schemaVersion: 1,
    work: {
      latestRun: {
        runId,
        turnId: 'user-turn',
        startedAt: 1,
        finishedAt: 2,
        status: 'cancelled',
        createdIds: [],
        updatedIds: [],
        discoveredIds: [],
      },
      artifacts: [],
      artifactCountTotal: 0,
      truncated: false,
    },
  })
  expect(expected).toEqual({ runId, turnId: 'user-turn', settled: true })
  const result = await recovery.readConversation('project', 'chat', ['user-turn'], expected)
  expect(result).toBeNull()
  expect(readOutput).not.toHaveBeenCalled()
})

it('accepts a legacy Work result that recorded the human turn id as its run id', async () => {
  const process: RecoverableProcess = { id: 'p', pid: 1, projectKey: 'project', conversationId: 'chat',
    identity: { kind: 'conversation', runId: 'run-work-chat:abc:1', turnId: 'user-turn' } }
  const readOutput = vi.fn().mockRejectedValue(new Error('Expired retained log'))
  const port: ProcessService = { spawn: vi.fn(), send: vi.fn(), stop: vi.fn(), closeInput: vi.fn(), list: vi.fn().mockResolvedValue([]),
    recoveryList: vi.fn().mockResolvedValue([process]), readOutput }
  const recovery = new RecoveredTeamOutput(() => port, vi.fn(), vi.fn(), vi.fn())
  const expected = persistedConversationRecoveryRun({
    schemaVersion: 1,
    work: {
      latestRun: {
        runId: 'user-turn',
        turnId: 'user-turn',
        startedAt: 1,
        finishedAt: 2,
        status: 'completed',
        createdIds: [],
        updatedIds: [],
        discoveredIds: [],
      },
      artifacts: [],
      artifactCountTotal: 0,
      truncated: false,
    },
  })
  const result = await recovery.readConversation('project', 'chat', ['user-turn'], expected)
  expect(result).toBeNull()
  expect(readOutput).not.toHaveBeenCalled()
})

it('does not revive a stale failed read after the settled run leaves the retained-output list', async () => {
  const process: RecoverableProcess = { id: 'p', pid: 1, projectKey: 'project', conversationId: 'chat',
    identity: { kind: 'conversation', runId: 'run', turnId: 'turn' } }
  const finishedGap: RetainedProcessOutput = {
    version: 1,
    process,
    records: [],
    nextSequence: 0,
    hasMore: false,
    gap: true,
    finished: true,
    captureComplete: true,
    exit: { id: 'p', pid: 1, code: 0, signal: null },
    answeredRequests: [],
  }
  const readOutput = vi.fn().mockResolvedValue(finishedGap)
  const port: ProcessService = { spawn: vi.fn(), send: vi.fn(), stop: vi.fn(), closeInput: vi.fn(), list: vi.fn().mockResolvedValue([]),
    recoveryList: vi.fn().mockResolvedValue([process]), readOutput }
  const recovery = new RecoveredTeamOutput(() => port, vi.fn(), vi.fn(), vi.fn())
  await expect(recovery.readConversation('project', 'chat', ['turn']))
    .rejects.toBeInstanceOf(IncompleteTeamOutputError)

  // The durable result settled afterwards and the bounded completed list no
  // longer carries the finished root. The old failed connection is stale.
  vi.mocked(port.recoveryList!).mockResolvedValue([])
  const result = await recovery.readConversation('project', 'chat', ['turn'], { runId: 'run', turnId: 'turn', settled: true })
  expect(result).toBeNull()
  expect(recovery.view('project', 'chat')).toBeNull()
})
