// @vitest-environment node
import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { buildControlResponse, parseControlFrame } from '../host-adapter/control-protocol'
import { buildBootstrapUserPrompt, buildTryloV1Args } from '../host-adapter/trylo-v1-runner'
import type { FilePath } from '../host-adapter/types'
import { sendWorkChat } from '../work-chat/work-chat-adapter'
import { setCliRuntimeResolution, resetCliRuntimeResolution } from './cli-runtime-resolution'
import { settingsForCodeRun } from './conversation-run-supervisor'
import type { SettingsForCodeRun } from './runtime-types'

const cliDist = process.env.TRYLO_UL_PROOF_CLI
const output = process.env.TRYLO_UL_PROOF_OUT

afterEach(resetCliRuntimeResolution)

function nativeEnvironment(profile: string): NodeJS.ProcessEnv {
  const nativeKeys = new Set(['systemroot', 'windir', 'comspec', 'path', 'pathext', 'temp', 'tmp'])
  const native = Object.fromEntries(Object.entries(process.env).filter(([key]) => nativeKeys.has(key.toLowerCase())))
  return { ...native, TRYLO_HOME: profile, TRYLO_API_KEY: 'local-fixture-only' }
}

async function dispatch(input: SettingsForCodeRun, profile: string, prompt: string): Promise<{ stdout: string; stderr: string }> {
  const { command, args } = buildTryloV1Args({
    cliPath: input.cliPath, nodeProgram: input.cliNodeProgram, cwd: input.cwd,
    permissionLevel: 'read_only', providerId: input.providerId, endpoint: input.apiHost,
    model: input.apiModel, systemPrompt: input.systemPrompt, learning: input.learning,
    centralRuntimePolicy: input.centralRuntimePolicy,
  })
  return new Promise((resolveOutput, reject) => {
    const env = nativeEnvironment(profile)
    if (input.userLearningTurn !== undefined) env.TRYLO_USER_LEARNING_TURN = input.userLearningTurn
    const child = spawn(command, args, { cwd: input.cwd, env, windowsHide: true })
    let stdout = '', stderr = '', partial = ''
    const deadline = setTimeout(() => {
      child.kill()
      reject(new Error(`native fixture did not settle after prompt ${prompt}: ${stderr}\n${stdout}`))
    }, 120_000)
    child.stdout.setEncoding('utf8').on('data', (bytes: string) => {
      stdout += bytes
      partial += bytes
      const lines = partial.split('\n')
      partial = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim().length === 0) continue
        const frame = JSON.parse(line)
        if (frame.type === 'run_result' && !child.stdin.writableEnded) child.stdin.end()
        const control = parseControlFrame(frame)
        if (control?.kind === 'permission' && !child.stdin.writableEnded) {
          const allowed = control.toolName === 'read_file' && control.input.path === 'sample.txt'
          child.stdin.write(buildControlResponse(control.requestId, allowed, control.input))
        }
      }
    })
    child.stderr.setEncoding('utf8').on('data', (bytes: string) => { stderr += bytes })
    child.on('error', error => {
      clearTimeout(deadline)
      reject(error)
    })
    child.on('close', code => {
      clearTimeout(deadline)
      if (code === 0) resolveOutput({ stdout, stderr })
      else reject(new Error(`native CLI exit ${code}: ${stderr}\n${stdout}`))
    })
    child.once('spawn', () => {
      child.stdin.write(buildBootstrapUserPrompt([], prompt), error => {
        if (error) reject(error)
      })
    })
  })
}

it.skipIf(!cliDist || !output)('Code teaches and Work applies a CLI-owned preference through the Windows CLI protocol', async () => {
  const home = await mkdtemp(join(resolve(output!), 'desktop-bridge-'))
  const workspace = join(home, 'workspace') as FilePath
  const profile = join(home, 'profile')
  await Promise.all([mkdir(workspace), mkdir(profile)])
  setCliRuntimeResolution({ cliScript: resolve(cliDist!, 'cmd/trylo/main.js'), cliSource: 'dev-checkout',
    nodeProgram: process.execPath, nodeSource: 'bundled' })

  const requests: { systems: string[]; prefix: string[]; userPolicy: string[]; personalized: boolean }[] = []
  const provider = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body: { messages: { role: string; content: string }[] } = JSON.parse(raw)
    const systems = body.messages.filter(message => message.role === 'system').map(message => message.content)
    const firstConversation = body.messages.findIndex(message => message.role !== 'system')
    const prefix = body.messages.slice(0, firstConversation < 0 ? body.messages.length : firstConversation)
      .map(message => message.content)
    const userPolicy = systems.filter(text => text.includes('[user policy]'))
    const personalized = userPolicy.some(text => text.includes('先给结论'))
    requests.push({ systems, prefix, userPolicy, personalized })
    const text = personalized ? '## 结论\n完成。' : '## 背景\n完成。'
    const needsTool = body.messages.some(message => message.role === 'user' && message.content.includes('先读取 sample.txt'))
      && !body.messages.some(message => message.role === 'tool')
    const delta = needsTool ? { tool_calls: [{ index: 0, id: 'sample-read', type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: 'sample.txt' }) } }] } : { content: text }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: needsTool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise<void>(ready => provider.listen(0, '127.0.0.1', ready))
  try {
    const settings = {
      providerId: 'openai-compatible', apiFormat: 'openai' as const,
      apiHost: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/chat/completions`,
      apiModel: 'trylo-user-learning-replay-v1', userLearning: { enabled: true }, systemPrompt: 'Code contract',
    }
    const code = settingsForCodeRun(settings, workspace)
    expect(code.learning).toBe('user')
    expect(code.centralLearningAllowance).toBeUndefined()
    await dispatch(code, profile, '记住我的长期协作偏好，在所有工作区的周报先给结论，再展开依据。')

    const work = async (run: SettingsForCodeRun, prompt: string) => {
      let result = { stdout: '', stderr: '' }
      await sendWorkChat({ runCode: async (_project, _conversation, request) => {
        expect(request.surface).toBe('work')
        result = await dispatch(request.settings, profile, request.prompt)
      } }, {
        projectKey: 'workspace', conversationId: 'work', text: prompt, settings: run,
        systemPrompt: 'Work contract', permissionLevel: 'read_only', priorMessages: [], onEvents: () => {},
      })
      return result
    }

    expect((await work(code, '写一份本周工作简报。')).stdout).toContain('结论')
    expect(requests.map(item => item.personalized)).toEqual([false, true])
    expect(requests[0]?.systems.join('\n')).toContain('Code contract')
    expect(requests[1]?.systems.join('\n')).toContain('Work contract')

    const ledger = join(profile, 'learning', 'user', 'ledger.ndjson')
    const before = await readFile(ledger)
    const noTrace = settingsForCodeRun(settings, workspace, { collectNewLearning: false, retention: 'session_only' })
    expect((await work(noTrace, '写一份本周工作简报。')).stdout).toContain('背景')
    expect(requests.at(-1)?.personalized).toBe(false)
    expect(await readFile(ledger)).toEqual(before)

    const switchedOff = settingsForCodeRun({ ...settings, userLearning: { enabled: false } }, workspace)
    expect(switchedOff.userLearningTurn).toBe('off')
    const staleEnable = { ...switchedOff, learning: 'user' as const }
    expect((await work(staleEnable, '写一份本周工作简报。')).stdout).toContain('背景')
    expect(await readFile(ledger)).toEqual(before)

    const collectOnly = settingsForCodeRun(settings, workspace, {
      collectNewLearning: true, applyExistingPreferences: false, retention: 'normal',
    })
    expect(collectOnly.userLearningTurn).toBe('collect_only')
    expect((await work(collectOnly, '写一份本周工作简报。')).stdout).toContain('背景')
    expect(await readFile(ledger)).not.toEqual(before)

    await writeFile(join(workspace, 'sample.txt'), 'fixture evidence')
    const beforeTool = requests.length
    const tool = await dispatch(code, profile, '先读取 sample.txt，再写一份本周工作简报。')
    expect(tool.stdout).toContain('fixture evidence')
    expect(tool.stdout).toContain('结论')
    const [initial, followUp] = requests.slice(beforeTool)
    expect(requests.length - beforeTool).toBe(2)
    expect(followUp?.prefix).toEqual(initial?.prefix)
    expect(followUp?.userPolicy).toEqual(initial?.userPolicy)
    expect(followUp?.personalized).toBe(true)

    const lock = join(profile, 'learning', 'user', 'facts.lock')
    await writeFile(lock, 'isolated test lock')
    const locked = await work(code, '写一份本周工作简报。')
    expect(locked.stdout).toContain('背景')
    expect(locked.stderr).toContain('ledger_locked')
    await unlink(lock)
    expect((await work(code, '写一份本周工作简报。')).stdout).toContain('结论')

    await appendFile(ledger, '{broken historical line}\n')
    const damaged = await work(code, '写一份本周工作简报。')
    expect(damaged.stdout).toContain('背景')
    expect(damaged.stderr).toContain('ledger_unreadable')
    await writeFile(join(home, 'bridge-results.json'), JSON.stringify({
      dispatch: 'Desktop Code settings / Work adapter / production Windows CLI stdin, stdout and SSE',
      requests: requests.map(item => item.personalized), cacheMessagesEqual: true,
      privateLedgerUnchanged: true, explicitOffWins: true, collectOnlyWrites: true,
      lockFallsBackAndRecovers: true, corruptLedgerFallsBack: true,
    }, null, 2))
  } finally {
    await new Promise<void>(closed => provider.close(() => closed()))
  }
}, 360_000)
