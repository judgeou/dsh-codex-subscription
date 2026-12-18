import { isAccessFailureMessage } from './http-failure.js'

// Settings may close while the external browser is open. Retain just the
// first sign-in handle in memory, never the URL, device code or prompt.
export function createSignInTracker() {
  let pending
  return {
    start(request) {
      const handle = request.then(({ id, method }) => ({ id, method, phase: 'starting' }), () => undefined)
      pending = handle
      void handle.then(value => { if (!value && pending === handle) pending = undefined })
    },
    resume: () => pending,
    clear(id) {
      const handle = pending
      void handle?.then(value => { if (pending === handle && value?.id === id) pending = undefined })
    },
  }
}

/** Reconcile a login flow with the credential store without exposing credentials. */
export async function readLoginProgress({ flow, readFlow, readAccount, accountFlow = false }) {
  try {
    const nextFlow = await readFlow()
    if (nextFlow.phase === 'failed' && (accountFlow || isAccessFailureMessage(nextFlow.error))) return { flow: nextFlow }
    if (nextFlow.phase === 'failed') {
      try {
        const account = await readAccount()
        if (account?.authenticated === true) {
          return {
            flow: {
              id: flow.id,
              method: flow.method,
              phase: 'authenticated',
              authenticated: true,
            },
            account,
            recovered: true,
          }
        }
      } catch {
        // Keep the provider's terminal failure when account state is unavailable.
      }
    }
    if (nextFlow.phase !== 'authenticated') return { flow: nextFlow }
    const account = await readAccount()
    if (account?.authenticated !== true) {
      return { flow: { id: flow.id, method: flow.method, phase: 'failed', authenticated: false, failure: 'credential-store' } }
    }
    return { flow: nextFlow, account }
  } catch (flowError) {
    // The already active account cannot confirm an add or renewal.
    if (accountFlow) throw flowError
    try {
      const account = await readAccount()
      if (account?.authenticated === true) {
        return {
          flow: {
            id: flow.id,
            method: flow.method,
            phase: 'authenticated',
            authenticated: true,
          },
          account,
          recovered: true,
        }
      }
    } catch {
      // Preserve the original flow failure as the actionable diagnostic.
    }
    if (flowError?.message === 'unknown Codex login') {
      return { flow: { id: flow.id, method: flow.method, phase: 'failed', authenticated: false } }
    }
    throw flowError
  }
}
