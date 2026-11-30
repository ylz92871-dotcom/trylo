import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FilePeek } from '../components/app-shell/FilePeek'
import { SentPolicyReceipt } from '../components/user-learning/SentPolicyReceipt'
import { UserLearningPanel } from '../components/user-learning/UserLearningPanel'
import type { LearningPort } from '../learning/learning-port'
import { NodeProcessFixture } from '../host-adapter/cli-node-process.fixture'
import type { LoopEvent } from '../host-adapter/loop-events'
import type { FilePath } from '../host-adapter/types'
import { createCliPolicyClient } from '../user-learning/cli-policy'
import { usePolicyReceipt } from '../user-learning/use-policy-receipt'
import { emptySnapshot } from '../user-learning/store'
import { sendWorkChat } from '../work-chat/work-chat-adapter'
import { resetCliRuntimeResolution, setCliRuntimeResolution } from './cli-runtime-resolution'
import { CodePermissionRegistry } from './code-permission-registry'
import { CodeRunController, type CodeRunRequest } from './code-run-controller'
import { settingsForCodeRun } from './conversation-run-supervisor'

const host = vi.hoisted(() => ({
  service: null as import('../host-adapter/cli-node-process.fixture').NodeProcessFixture | null,
  openFile: vi.fn(async (_path: string) => undefined),
}))
vi.mock('../host-adapter/index', () => ({ hostAdapter: { get process() { return host.service } } }))
vi.mock('../host-adapter/tauri-detect', () => ({ isTauri: () => true }))
vi.mock('../components/work/tryloHostAdapter', () => ({ createTryloHostAdapter: () => host }))
vi.mock('../host-adapter/preview/office-pages', () => ({ invalidateOfficePages: vi.fn() }))
vi.mock('../components/preview', () => ({
  previewKindFor: () => 'text', previewKindLabel: () => 'Text',
  PreviewRouter: ({ content }: { content: string }) => <pre>{content}</pre>,
}))
// The runtime integrity guard has its own coverage and requires a Tauri FS bridge.
vi.mock('./cli-runtime-guard', () => ({ verifyCliRuntime: async () => ({ ok: true }) }))

type FrozenCase = {
  surface: 'code' | 'work'
  setup: string
  next: string
  path: string
  nextPath: string
  original: string
  corrected: string
  nextOriginal: string
  nextExpected: string
}

const dist = process.env.TRYLO_UL_PROOF_CLI
const output = process.env.TRYLO_UL_PROOF_OUT
const casesPath = process.env.TRYLO_UL_ARTIFACT_CASES
const enabled = Boolean(dist && output && casesPath)
const deadline = { timeout: 60_000 }

afterEach(() => {
  cleanup()
  resetCliRuntimeResolution()
  host.openFile.mockClear()
})

it.skipIf(!enabled).each(['code', 'work'] as const)(
  '%s records an edit and controls the next real CLI runs from the shared Desktop controls',
  async surface => {
    const bytes = await readFile(resolve(casesPath!))
    const checksum = createHash('sha256').update(bytes).digest('hex')
    const checksumFile = await readFile(resolve(casesPath!).replace(/\.json$/, '.sha256'), 'utf8')
    expect(checksum).toBe(checksumFile.split(/\s/, 1)[0])
    const { cases } = JSON.parse(bytes.toString('utf8')) as { cases: FrozenCase[] }
    const fixture = cases.find(item => item.surface === surface)!
    expect(fixture).toBeDefined()

    const runRoot = await mkdtemp(join(resolve(output!), 'desktop-artifact-' + surface + '-'))
    const cwd = join(runRoot, 'workspace') as FilePath
    const profile = join(runRoot, 'profile')
    await Promise.all([mkdir(cwd), mkdir(profile)])
    const cliPath = resolve(dist!, 'cmd/trylo/main.js') as FilePath
    await readFile(cliPath)
    setCliRuntimeResolution({ cliScript: cliPath, cliSource: 'dev-checkout',
      nodeProgram: process.execPath, nodeSource: 'bundled' })
    const nativeKeys = new Set(['systemroot', 'windir', 'comspec', 'path', 'pathext', 'temp', 'tmp'])
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => nativeKeys.has(key.toLowerCase())))
    const processService = new NodeProcessFixture({ ...env, TRYLO_HOME: profile })
    host.service = processService

    const conversationId = surface + '-artifact-conversation'
    const permissions = new CodePermissionRegistry({ onChange: () => {},
      send: async (id, line) => { await processService.send(id as never, line); return true } })
    const controller = new CodeRunController({ projectKey: 'workspace', conversationId,
      onChange: () => {}, permissions })
    const client = createCliPolicyClient({ process: processService, cwd, cliPath, nodeProgram: process.execPath },
      { surface, conversationId })

    const requests: { round: string; system: string; adopted: boolean; toolResult: boolean }[] = []
    const runs: { round: string; path: string; final: string; approvalId: string; outcome: LoopEvent }[] = []
    const actions: string[] = []
    const failures: string[] = []
    const rule = surface === 'code' ? 'Put exported types before exported functions.' : '先给结论，再交代背景。'
    let active: { round: string; path: string; original: string; reordered: string } | undefined
    const provider = createServer(async (request, response) => {
      let raw = ''
      for await (const chunk of request) raw += chunk
      const { messages } = JSON.parse(raw) as { messages: { role: string; content: string }[] }
      if (!active) { response.writeHead(400).end(); return }
      const system = messages.filter(item => item.role === 'system' || item.role === 'developer')
        .map(item => item.content).join('\n')
      const currentUser = messages.reduce((last, item, index) => item.role === 'user' ? index : last, -1)
      const toolResult = messages.slice(currentUser + 1).some(item => item.role === 'tool')
      const adopted = system.includes('[user policy]') && system.includes(rule)
      requests.push({ round: active.round, system, adopted, toolResult })
      const delta = toolResult ? { content: 'Artifact produced.' } : { tool_calls: [{
        index: 0, id: 'write-artifact-' + active.round, type: 'function', function: {
          name: 'write_file', arguments: JSON.stringify({
            path: active.path, content: adopted ? active.reordered : active.original,
          }),
        },
      }] }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [part, reason] of [[delta, null], [{}, toolResult ? 'stop' : 'tool_calls']]) {
        response.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: part, finish_reason: reason }] }) + '\n\n')
      }
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>(ready => provider.listen(0, '127.0.0.1', ready))
    const settings = { providerId: 'openai-compatible', apiFormat: 'openai' as const,
      apiKey: 'isolated-loopback-fixture', apiHost: 'http://127.0.0.1:' + (provider.address() as AddressInfo).port + '/chat/completions',
      apiModel: 'trylo-user-learning-artifact-replay', userLearning: { enabled: true } }

    let skipNext = false
    const perform = async (round: string, teach: boolean, expectAdopted: boolean) => {
      const path = teach ? fixture.path : fixture.nextPath
      const original = teach ? fixture.original : fixture.nextOriginal
      const reordered = teach ? fixture.corrected : fixture.nextExpected
      const fullPath = join(cwd, path)
      const before = await readFile(fullPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      active = { round, path, original, reordered }
      const outcome: LoopEvent[] = []
      const request = {
        prompt: teach ? fixture.setup : fixture.next, codeMode: 'agent' as const,
        settings: settingsForCodeRun(settings, cwd, skipNext
          ? { collectNewLearning: true, retention: 'normal', applyExistingPreferences: false } : undefined),
        permissionLevel: 'ask' as const, priorMessages: [],
        toolRuntime: null, onEvents: (events: readonly LoopEvent[]) => { outcome.push(...events) },
      }
      skipNext = false
      if (surface === 'code') {
        await controller.run({ ...request, surface })
      } else {
        await sendWorkChat({ runCode: (_project, _conversation, run: CodeRunRequest) => controller.run(run) }, {
          ...request, projectKey: 'workspace', conversationId, text: request.prompt,
        })
      }
      const approval = await waitFor(() => {
        const entry = permissions.list()[0]
        if (!entry) {
          expect(outcome.find(event => event.type === 'loop_end'), JSON.stringify(outcome)).toBeUndefined()
          throw new Error('waiting for native approval')
        }
        return entry
      }, deadline)
      expect(approval).toMatchObject({ toolName: 'write_file', conversationId, input: { path } })
      const duringApproval = await readFile(fullPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      expect(duringApproval).toBe(before)
      expect(await permissions.respond(approval.requestId, true)).toBe(true)
      const terminal = await waitFor(() => {
        const event = outcome.find(item => item.type === 'loop_end')
        if (!event) throw new Error('waiting for terminal event')
        return event
      }, deadline)
      expect(terminal).not.toMatchObject({ isError: true })
      await Promise.all(processService.exits.values())
      const result = await readFile(fullPath, 'utf8')
      expect(result).toBe(expectAdopted ? reordered : original)
      expect(requests.filter(item => item.round === round).map(item => item.adopted)).toEqual([expectAdopted, expectAdopted])
      runs.push({ round, path, final: result, approvalId: approval.requestId, outcome: terminal })
      return fullPath
    }

    try {
      const path = await perform('original', true, false)
      const previewProps = { path, allowedRoot: cwd, learningEdit: { client, path: fixture.path },
        onClose: () => {}, onReload: () => {} }
      const preview = render(<FilePeek {...previewProps} content={fixture.original} />)
      fireEvent.click(screen.getByRole('button', { name: '编辑产物并记录修改' }))
      await screen.findByRole('button', { name: '记录我的修改' }, deadline)
      expect(host.openFile).toHaveBeenCalledWith(path)
      await writeFile(path, fixture.corrected)
      fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }))
      preview.rerender(<FilePeek {...previewProps} content="" loading />)
      preview.rerender(<FilePeek {...previewProps} content={fixture.corrected} />)
      fireEvent.click(screen.getByRole('button', { name: '记录我的修改' }))
      await screen.findByText('已记录这次结构调整，相关任务可试用。', {}, deadline)
      actions.push('begin', 'external-save', 'refresh', 'commit')
      preview.unmount()

      await perform('held-out', false, true)
      const ReceiptViews = ({ refresh }: { refresh: number }) => {
        const [skipPending, setSkipPending] = useState(false)
        const view = usePolicyReceipt({ client, running: false, refresh, skipPending: refresh === 0 && skipPending,
          onSkip: () => { skipNext = true; setSkipPending(true) } })
        return <>
          <SentPolicyReceipt view={view} />
          <UserLearningPanel open snapshot={emptySnapshot(1, 'local-user')}
            settings={{ enabled: true, defaultMode: 'enforced', dimensionMode: {}, cognitionEnabled: true }}
            learningPort={{} as LearningPort} conversationPolicy={{ surface, view }} openedFrom={surface}
            onClose={() => {}} onSettingsChange={() => {}} />
        </>
      }
      const receipt = render(<ReceiptViews refresh={0} />)
      const panel = () => within(screen.getByRole('region', { name: '当前会话的偏好应用' }))
      expect(await panel().findByText(rule, {}, deadline)).toBeTruthy()
      fireEvent.click(await screen.findByText('已发送协作偏好', {}, deadline))
      const chat = within(screen.getByText('已发送协作偏好').closest('details')!)
      expect(chat.getByText(rule)).toBeTruthy()
      const shown = await client({ action: 'receipt' })
      expect(shown).toMatchObject({ status: 'sent', instructions: [rule],
        turnId: expect.any(String), attemptId: expect.any(String) })
      actions.push('receipt')
      fireEvent.click(panel().getByRole('button', { name: '仅下次发送跳过' }))
      expect(chat.getByRole('button', { name: '下次发送将跳过' })).toHaveProperty('disabled', true)
      actions.push('skip')
      await perform('skipped', false, false)
      await perform('resumed', false, true)

      receipt.rerender(<ReceiptViews refresh={1} />)
      fireEvent.click(screen.getByRole('button', { name: '协作偏好' }))
      fireEvent.click(await panel().findByRole('button', { name: '撤回偏好' }, deadline))
      await panel().findByText('已撤回，下次相关任务将跳过这条偏好。', {}, deadline)
      expect(screen.queryByText('已发送协作偏好')).toBeNull()
      actions.push('retract')
      receipt.unmount()
      await perform('after-retract', false, false)
    } catch (error) {
      failures.push(String(error))
      throw error
    } finally {
      cleanup()
      controller.dispose()
      await processService.dispose()
      host.service = null
      provider.closeAllConnections()
      await new Promise<void>(closed => provider.close(() => closed()))
      await writeFile(join(runRoot, 'desktop-artifact-proof.json'), JSON.stringify({
        surface, checksum, actions, runs, requests, failures, processArgs: processService.argv,
        nativeStdio: processService.wire, nativeStderr: processService.stderr, forceStops: processService.forceStops,
      }, null, 2) + '\n')
    }
  },
  360_000,
)
