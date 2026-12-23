import { expect, it, vi } from 'vitest'
import { createDesktopLibraryClients } from './library-clients'
import type { CliCommandInput, CliCommandResult } from '../host-adapter/cli-command'
import type { ProcessService } from '../host-adapter/process-service'
import type { FilePath } from '../host-adapter/types'

const emptyCatalog: CliCommandResult = {
  ok: true,
  stdout: JSON.stringify({ ok: true, value: { formatVersion: 1, items: [], total: 0 } }),
}

function baseRuntime() {
  return {
    process: {} as Pick<ProcessService, 'spawn' | 'stop'>,
    cliPath: 'D:/fixture/main.js' as FilePath,
    cwd: 'D:/fixture' as FilePath,
    env: { TRYLO_HOME: 'D:/fixture/home' },
  }
}

it('passes runtime-resolved tool env to the library CLI and keeps the base env on failure', async () => {
  const calls: CliCommandInput[] = []
  const run = vi.fn(async (input: CliCommandInput) => {
    calls.push(input)
    return emptyCatalog
  })
  let resolveExtraEnvCalls = 0
  const resolveExtraEnv = async (_signal: AbortSignal): Promise<Readonly<Record<string, string>> | undefined> => {
    resolveExtraEnvCalls += 1
    if (resolveExtraEnvCalls === 1)
      return {
        TRYLO_MCP_RUNTIME_REGISTRY: 'D:/profiles/registry.json',
        TRYLO_MCP_RUNTIME_MODE: 'overlay',
        TRYLO_MEDIA_CONFIG: '{"version":1}',
      }
    throw new Error('tool service not ready')
  }
  const clients = createDesktopLibraryClients(baseRuntime(), run, undefined, resolveExtraEnv)
  const context = { memberId: 'personal_agent', scope: 'D:/fixture' }

  const first = await clients.tools.query(context, new AbortController().signal)
  expect(first.ok).toBe(true)
  expect(calls[0]?.env).toEqual({
    TRYLO_HOME: 'D:/fixture/home',
    TRYLO_MCP_RUNTIME_REGISTRY: 'D:/profiles/registry.json',
    TRYLO_MCP_RUNTIME_MODE: 'overlay',
    TRYLO_MEDIA_CONFIG: '{"version":1}',
  })

  const second = await clients.tools.query(context, new AbortController().signal)
  expect(second.ok).toBe(true)
  expect(calls[1]?.env).toEqual({ TRYLO_HOME: 'D:/fixture/home' })
  expect(resolveExtraEnvCalls).toBe(2)
})