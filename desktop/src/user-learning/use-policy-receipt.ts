import { useEffect, useState } from 'react'
import type { CliPolicyClient, SentPolicy } from './cli-policy'

type ReadResult = { readonly status: 'none' | 'unavailable' }
  | { readonly status: 'sent'; readonly receipt: SentPolicy }
type Withdrawal = 'idle' | 'pending' | 'failed'
type State = { readonly status: 'idle' | 'loading' | 'waiting' | 'none' | 'unavailable' | 'retracted' }
  | { readonly status: 'sent'; readonly receipt: SentPolicy; readonly withdrawal: Withdrawal }

export type PolicyReceiptView = {
  readonly state: State
  readonly skipPending: boolean
  readonly onSkip: () => void
  readonly onRetract: () => Promise<boolean>
  readonly onRetry: () => void
}

export function usePolicyReceipt({ client, running, refresh, skipPending, onSkip }: {
  readonly client?: CliPolicyClient
  readonly running: boolean
  readonly refresh: number
  readonly skipPending: boolean
  readonly onSkip: () => void
}): PolicyReceiptView {
  const [retry, setRetry] = useState(0)
  const [loaded, setLoaded] = useState<{
    client: CliPolicyClient; refresh: number; retry: number; result: ReadResult
  }>()
  const [withdrawal, setWithdrawal] = useState<{
    client: CliPolicyClient; receiptId: string; status: 'pending' | 'failed' | 'retracted'
  }>()

  const currentWithdrawal = withdrawal?.client === client ? withdrawal : undefined
  const withdrawing = currentWithdrawal?.status === 'pending'
  useEffect(() => {
    if (!client || running || withdrawing) return
    const request = new AbortController()
    const read = async () => {
      const response = await client({ action: 'receipt' }, request.signal)
      if (request.signal.aborted) return
      const result: ReadResult = response.status === 'sent' ? { status: 'sent', receipt: response }
        : { status: response.status === 'none' ? 'none' : 'unavailable' }
      setLoaded({ client, refresh, retry, result })
    }
    void read()
    return () => request.abort()
  }, [client, refresh, retry, running, withdrawing])

  const current = loaded?.client === client && loaded?.refresh === refresh && loaded.retry === retry
    ? loaded.result : undefined
  let state: State
  if (!client) state = { status: 'idle' }
  else if (currentWithdrawal?.status === 'retracted' && (current?.status !== 'sent'
    || currentWithdrawal.receiptId === current.receipt.receiptId)) state = { status: 'retracted' }
  else if (current?.status === 'sent') state = {
    ...current,
    withdrawal: currentWithdrawal?.receiptId === current.receipt.receiptId
      && currentWithdrawal.status !== 'retracted' ? currentWithdrawal.status : 'idle',
  }
  else if (running) state = { status: 'waiting' }
  else state = current ?? { status: 'loading' }

  const onRetract = async () => {
    if (!client || state.status !== 'sent' || withdrawing) return false
    const { receiptId, generation } = state.receipt
    const request = { client, receiptId, status: 'pending' as const }
    setWithdrawal(request)
    const result = await client({ action: 'retract', receiptId, generation })
    const retracted = result.status === 'retracted'
    setWithdrawal(active => active === request ? { ...request, status: retracted ? 'retracted' : 'failed' } : active)
    return retracted
  }

  return { state, skipPending, onSkip, onRetract, onRetry: () => setRetry(value => value + 1) }
}
