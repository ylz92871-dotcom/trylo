import { describe, expect, it, vi } from 'vitest'
import { ApprovalService } from '../approval/approval-service'
import { CodePermissionRegistry } from '../runtime/code-permission-registry'
import type { WindowsLeaseGrant } from '../tooling/tool-risk-classifier'
import { RemoteRouter, type RemoteRouterContext } from './remote-routing'

function fixture(send: (processId: string, line: string) => Promise<boolean>) {
  const lease: WindowsLeaseGrant = {
    kind: 'windows-click', actionClass: 'windows-desktop', conversationId: 'conversation', ttlMs: 60_000,
    window: { hwnd: 42, pid: 99, processStartedAt100ns: 1, digest: 'target', title: 'Target window' },
  }
  const grant = vi.fn()
  const registry = new CodePermissionRegistry({
    onChange: () => {}, send, onLeaseGrant: grant,
    riskClassifier: {
      serverNames: () => ['trylo-windows'],
      classify: request => ({
        behavior: 'prompt', risk: 'sensitive', reasonCode: 'target_approval', lease,
        preview: { kind: 'summary', title: 'Control target', target: 'Target window', reason: 'Approval needed' },
        audit: { at: 1, profileId: 'work.core.v1', packageId: 'windows-mcp', toolName: request.toolName,
          behavior: 'prompt', risk: 'sensitive', reasonCode: 'target_approval', inputDigest: 'digest', pathZones: [] },
      }),
    },
  })
  registry.handleControlFrame({ kind: 'permission', requestId: 'approval', toolName: 'mcp__trylo-windows__Click', input: {} }, {
    processId: 'process', projectKey: 'project', conversationId: 'conversation', projectRoot: 'D:/project',
    permissionLevel: 'workspace_write', profileId: 'work.core.v1', managedPackageIds: ['windows-mcp'],
  })
  const respond = vi.fn(async () => ({}))
  const context: RemoteRouterContext = {
    workspaces: { list: () => [], activeProjectId: () => 'project', select: async () => {} },
    sessions: { list: () => [], activeSessionId: () => 'conversation', select: async () => ({ switching: false }) },
    approvals: new ApprovalService({ code: {
      isPending: id => registry.list().some(request => request.requestId === id),
      respond: (id, allow) => registry.respond(id, allow),
    } }),
    sendTask: async () => {}, cancelTask: async () => {},
    artifacts: { list: async () => [], read: async () => { throw new Error('Unused artifact authority') } },
    chatHandle: null, settings: () => { throw new Error('Unused settings authority') },
    projectKey: () => 'project', conversationId: () => 'conversation', mode: () => 'work',
    onSelectionChanged: () => {}, respond,
  }
  const router = new RemoteRouter(context)
  const decide = (id: string, decision: 'allow' | 'deny' = 'allow') => router.handle({
    requestId: id, name: 'permission', payload: { requestId: 'approval', decision },
  })
  return { registry, grant, respond, decide, lease }
}

describe('remote approval delivery through the production permission registry', () => {
  it('allows a new explicit decision after the authority reports a failed delivery', async () => {
    const send = vi.fn(async () => true).mockResolvedValueOnce(false)
    const h = fixture(send)
    await h.decide('first-http-request')
    expect(h.registry.list().some(request => request.requestId === 'approval')).toBe(true)
    expect(h.grant).not.toHaveBeenCalled()
    await h.decide('retry-http-request')
    expect(send).toHaveBeenCalledTimes(2)
    expect(h.grant.mock.calls).toEqual([[h.lease]])
    expect(h.registry.list()).toEqual([])
  })

  it('joins concurrent allows, rejects a competing denial and grants the target lease once', async () => {
    let deliver!: (sent: boolean) => void
    const send = vi.fn(() => new Promise<boolean>(resolve => { deliver = resolve }))
    const h = fixture(send)
    const first = h.decide('phone-a')
    const duplicate = h.decide('phone-b')
    await h.decide('phone-c', 'deny')
    expect(send).toHaveBeenCalledTimes(1)
    expect(h.grant).not.toHaveBeenCalled()
    expect(h.respond).toHaveBeenCalledWith('phone-c', false, undefined, expect.objectContaining({ code: 'DECISION_CONFLICT' }))
    deliver(true)
    await Promise.all([first, duplicate])
    await h.decide('late-retry')
    expect(send).toHaveBeenCalledTimes(1)
    expect(h.grant.mock.calls).toEqual([[h.lease]])
  })
})
