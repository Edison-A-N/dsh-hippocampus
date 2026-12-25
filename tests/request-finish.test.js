/**
 * Request recovery across both DSH host contracts. DSH 0.2.2-rc.3 through
 * 0.3.x report a failed model request through `agent/request-error`; DSH 0.4
 * removed that event and reports every finished attempt (success or failure)
 * through `agent/request-finish`. DSH 0.4 also reports a reply cut at an
 * output cap the LLM runtime lowered to fit the window (`max-tokens` carrying
 * `maxTokens`), which the stock backend resends once with its compaction in
 * `beforeResend`. Each host emits only one of the two error events; the
 * plugin registers both listeners in registerCompactionEngine, sharing one
 * recovery path and one per-agent budget across overflow and lowered-cap
 * cuts. The tests below drive that real registration path with a fake host
 * loader and a stubbed engine, so removing either listener fails them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerCompactionEngine, isContextOverflowFinish, isLoweredOutputCapFinish } from '../lib/index.js'
import { CompartmentCompaction } from '../lib/historian.js'
import { HippocampusCompaction } from '../lib/compaction.js'

const SIGNAL = new AbortController().signal
const OVERFLOW_REASON = { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }
const CUT_REASON = { kind: 'max-tokens', maxTokens: 1024 }

/** The host exports registerCompactionEngine needs, without a DSH install. */
function fakeHost() {
  return async () => ({
    compactionModule: {
      CompactionId: value => ({ value }),
      compactCheckpointSource: id => ({ kind: 'compact-checkpoint', compactionId: id }),
      toolPairingBalancedBefore: () => true,
      toolPairingBalancedAfter: () => true,
      CompactionEngine: class { constructor(ctx) { this.ctx = ctx } },
    },
    llmModule: {},
  })
}

/** Run the real registerCompactionEngine; stub the engine it constructs. */
async function harness(t, compact = target => { target.session.surface.replaceGeneration += 1; return null }, { compactable = true } = {}) {
  const handlers = new Map()
  const registered = []
  const warnings = []
  const ctx = {
    logger: { warn: message => warnings.push(message), info() {} },
    on(event, handler) {
      registered.push(event)
      assert.equal(handlers.has(event), false, `event ${event} registered twice`)
      handlers.set(event, handler)
    },
    // An isolated launch environment: every HIPPOCAMPUS_* knob reads as unset,
    // so a value in the test runner's process environment (for example
    // HIPPOCAMPUS_COMPACTION=checkpoint) cannot switch the engine under test.
    get(name) {
      if (name !== 'launchEnvironment') return undefined
      return { get: () => ({ value: '' }) }
    },
  }
  const calls = []
  const probes = []
  const probe = { compactable, get calls() { return probes.length } }
  const agent = { session: { surface: { replaceGeneration: 0 } } }
  // The real registration path builds the engine; only its two expensive
  // steps are replaced, on this instance, so harnesses never share state.
  const engine = await registerCompactionEngine(ctx, { store: {}, loadHost: fakeHost() })
  assert.ok(engine instanceof CompartmentCompaction)
  delete engine.compactIfNeeded
  engine.compactIfNeeded = async (target, trigger, signal) => {
    calls.push({ target, trigger, signal })
    return compact(target, signal)
  }
  engine.hasCompactableRange = (target) => {
    probes.push(target)
    return typeof probe.compactable === 'function' ? probe.compactable(target) : probe.compactable
  }
  return { handlers, registered, calls, agent, engine, probe, warnings }
}

function counter() {
  let calls = 0
  return {
    next: async () => { calls += 1; return undefined },
    get calls() { return calls },
  }
}

test('registerCompactionEngine registers overflow recovery on both host events', async t => {
  const { handlers, registered } = await harness(t)
  assert.deepEqual(registered, ['agent/pre-step', 'session/event', 'agent/status', 'agent/request-finish', 'agent/request-error'])
  assert.equal(typeof handlers.get('agent/request-finish'), 'function')
  assert.equal(typeof handlers.get('agent/request-error'), 'function')
})

test('request-finish: a CONTEXT_WINDOW_EXCEEDED failure that advances the surface retries once, then hands back to next()', async t => {
  const { handlers, calls, agent } = await harness(t)
  const handler = handlers.get('agent/request-finish')
  const gate = counter()
  const next = gate.next
  const payload = { agent, reason: OVERFLOW_REASON, signal: SIGNAL }

  assert.deepEqual(await handler(payload, next), { kind: 'retry' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, agent)
  assert.equal(calls[0].trigger, 'context-overflow')
  assert.equal(calls[0].signal, SIGNAL)
  assert.equal(gate.calls, 0)

  // The budget allows one recovery per agent until the model answers: the
  // next overflow goes to next() without calling the engine again.
  assert.equal(await handler(payload, next), undefined)
  assert.equal(calls.length, 1)
  assert.equal(gate.calls, 1)

  // A successful model answer in the session restores the budget.
  handlers.get('session/event')(agent.session, { type: 'assistant/message' })
  assert.deepEqual(await handler(payload, next), { kind: 'retry' })
  assert.equal(calls.length, 2)
})

test('request-finish: an aborted finish carrying CONTEXT_WINDOW_EXCEEDED retries through the handler', async t => {
  const { handlers, calls, agent } = await harness(t)
  const gate = counter()
  const next = gate.next
  const result = await handlers.get('agent/request-finish')(
    { agent, reason: { kind: 'aborted', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, signal: SIGNAL },
    next,
  )
  assert.deepEqual(result, { kind: 'retry' })
  assert.equal(calls.length, 1)
  assert.equal(gate.calls, 0)
})

test('request-error (DSH 0.2.2-0.3.x): a CONTEXT_WINDOW_EXCEEDED failure retries once and resets on idle', async t => {
  const { handlers, calls, agent } = await harness(t)
  const handler = handlers.get('agent/request-error')
  const gate = counter()
  const next = gate.next
  const payload = { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: SIGNAL }

  assert.deepEqual(await handler(payload, next), { kind: 'retry' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].trigger, 'context-overflow')
  assert.equal(gate.calls, 0)

  // Budget exhausted: next() is called once, the engine is not.
  assert.equal(await handler(payload, next), undefined)
  assert.equal(calls.length, 1)
  assert.equal(gate.calls, 1)

  // Returning to idle restores the budget.
  handlers.get('agent/status')({ agent, status: 'idle' })
  assert.deepEqual(await handler(payload, next), { kind: 'retry' })
  assert.equal(calls.length, 2)
})

test('request-error: other failure codes and a cancelled turn defer to next() without compacting', async t => {
  const { handlers, calls, agent } = await harness(t)
  const gate = counter()
  const next = gate.next
  const handler = handlers.get('agent/request-error')
  for (const failure of [{ code: 'RATE_LIMIT' }, { code: 'UNKNOWN' }, undefined]) {
    assert.equal(await handler({ agent, failure, signal: SIGNAL }, next), undefined, `failure ${JSON.stringify(failure)}`)
  }
  const aborted = new AbortController()
  aborted.abort()
  assert.equal(await handler({ agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: aborted.signal }, next), undefined)
  assert.equal(gate.calls, 4)
  assert.equal(calls.length, 0)
})

test('both listeners share one budget: a retry on one host event leaves the other with next()', async t => {
  const { handlers, calls, agent } = await harness(t)
  const gate = counter()
  const next = gate.next
  assert.deepEqual(await handlers.get('agent/request-finish')({ agent, reason: OVERFLOW_REASON, signal: SIGNAL }, next), { kind: 'retry' })
  assert.equal(await handlers.get('agent/request-error')({ agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: SIGNAL }, next), undefined)
  assert.equal(calls.length, 1)
  assert.equal(gate.calls, 1)
})

test('request-finish: successful and unrelated finishes defer to next() without compacting', async t => {
  const { handlers, calls, agent } = await harness(t)
  const gate = counter()
  const next = gate.next
  const handler = handlers.get('agent/request-finish')
  for (const reason of [
    { kind: 'stop' },
    { kind: 'tool-calls' },
    { kind: 'max-tokens' },
    { kind: 'error', failure: { code: 'RATE_LIMIT' } },
    { kind: 'error', failure: { code: 'UNKNOWN' } },
    { kind: 'aborted', failure: { code: 'ABORTED' } },
    { kind: 'stop', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } },
    undefined,
  ]) {
    assert.equal(await handler({ agent, reason, signal: SIGNAL }, next), undefined, `reason ${JSON.stringify(reason)} must not retry`)
  }
  assert.equal(gate.calls, 8)
  assert.equal(calls.length, 0)
})

test('no durable progress, a reported result without a surface advance, or a throw without progress defer to next()', async t => {
  const overflow = OVERFLOW_REASON

  const none = await harness(t, () => null)
  let nextCalls = 0
  const next = async () => { nextCalls += 1; return undefined }
  assert.equal(await none.handlers.get('agent/request-finish')({ agent: none.agent, reason: overflow, signal: SIGNAL }, next), undefined)
  assert.equal(nextCalls, 1)

  // A reported result alone is not proof the retry would build from a smaller
  // surface; the stock DSH backend also requires replaceGeneration to advance.
  const resultOnly = await harness(t, () => ({ shadowedSeqs: [1] }))
  assert.equal(await resultOnly.handlers.get('agent/request-finish')({ agent: resultOnly.agent, reason: overflow, signal: SIGNAL }, next), undefined)
  assert.equal(nextCalls, 2)

  const thrown = await harness(t, () => { throw new Error('summary failed') })
  assert.equal(await thrown.handlers.get('agent/request-error')({ agent: thrown.agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: SIGNAL }, next), undefined)
  assert.equal(nextCalls, 3)

  const aborted = new AbortController()
  aborted.abort()
  const progress = await harness(t)
  assert.equal(await progress.handlers.get('agent/request-finish')({ agent: progress.agent, reason: overflow, signal: aborted.signal }, next), undefined)
  assert.equal(progress.calls.length, 0)
  assert.equal(nextCalls, 4)
})

test('durable progress before a throw still retries; cancellation during compaction prevents the retry', async t => {
  const gate = counter()
  const next = gate.next

  const throwAfter = await harness(t, target => {
    target.session.surface.replaceGeneration += 1
    throw new Error('summary failed after prune')
  })
  assert.deepEqual(await throwAfter.handlers.get('agent/request-finish')({ agent: throwAfter.agent, reason: OVERFLOW_REASON, signal: SIGNAL }, next), { kind: 'retry' })
  assert.equal(gate.calls, 0)

  const controller = new AbortController()
  const abortDuring = await harness(t, target => {
    target.session.surface.replaceGeneration += 1
    controller.abort()
    return null
  })
  assert.equal(await abortDuring.handlers.get('agent/request-finish')({ agent: abortDuring.agent, reason: OVERFLOW_REASON, signal: controller.signal }, next), undefined)
  assert.equal(gate.calls, 1)
  assert.equal(abortDuring.calls.length, 1)
})

test('a downstream retry returned by next() is passed through when recovery declines', async t => {
  const { handlers, agent } = await harness(t, () => null)
  const beforeResend = async () => {}
  const downstream = async () => ({ kind: 'retry', beforeResend })
  assert.deepEqual(await handlers.get('agent/request-finish')({ agent, reason: OVERFLOW_REASON, signal: SIGNAL }, downstream), { kind: 'retry', beforeResend })
})

test('request-finish: a reply cut at a lowered output cap returns retry with beforeResend, which compacts before the resend', async t => {
  const { handlers, calls, agent, probe } = await harness(t)
  const gate = counter()
  const payload = { agent, reason: CUT_REASON, signal: SIGNAL }

  const action = await handlers.get('agent/request-finish')(payload, gate.next)
  assert.equal(action.kind, 'retry')
  assert.equal(typeof action.beforeResend, 'function')
  // Nothing is compacted until the loop runs the callback, after it has
  // logged the discarded attempt; the retry itself is already the answer.
  assert.equal(calls.length, 0)
  assert.equal(gate.calls, 0)
  assert.equal(probe.calls, 1)

  await action.beforeResend()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target, agent)
  assert.equal(calls[0].trigger, 'context-overflow')
  assert.equal(calls[0].signal, SIGNAL)
  assert.equal(agent.session.surface.replaceGeneration, 1)
  assert.equal(gate.calls, 0)
})

test('request-finish: a lowered-cap cut is resent once even when compaction fails, stalls, or is cancelled mid-way', async t => {
  const gate = counter()
  const payloadFor = h => ({ agent: h.agent, reason: CUT_REASON, signal: SIGNAL })

  // Compaction throws: logged, the callback still resolves, the retry stands.
  const thrown = await harness(t, () => { throw new Error('summary failed') })
  const fromThrow = await thrown.handlers.get('agent/request-finish')(payloadFor(thrown), gate.next)
  assert.equal(fromThrow.kind, 'retry')
  await fromThrow.beforeResend()
  assert.equal(thrown.calls.length, 1)
  assert.equal(thrown.warnings.length, 1)
  assert.equal(gate.calls, 0)

  // Compaction reports nothing and leaves the surface unchanged: still resent
  // once (the host contract: "whether or not the compaction succeeds"), and
  // the spent budget stops a second retry.
  const stalled = await harness(t, () => null)
  const fromStall = await stalled.handlers.get('agent/request-finish')(payloadFor(stalled), gate.next)
  assert.equal(fromStall.kind, 'retry')
  await fromStall.beforeResend()
  assert.equal(stalled.calls.length, 1)
  assert.equal(await stalled.handlers.get('agent/request-finish')(payloadFor(stalled), gate.next), undefined)
  assert.equal(stalled.calls.length, 1)
  assert.equal(gate.calls, 1)

  // The turn is cancelled while compaction runs: the callback resolves
  // quietly, and the budget stays spent.
  const controller = new AbortController()
  const cancelled = await harness(t, target => {
    target.session.surface.replaceGeneration += 1
    controller.abort()
    return null
  })
  const fromCancel = await cancelled.handlers.get('agent/request-finish')({ agent: cancelled.agent, reason: CUT_REASON, signal: controller.signal }, gate.next)
  assert.equal(fromCancel.kind, 'retry')
  await fromCancel.beforeResend()
  assert.equal(cancelled.calls.length, 1)
  assert.equal(cancelled.warnings.length, 0)
  assert.equal(gate.calls, 1)

  // Cancelled before the callback runs: it does not compact at all.
  const pre = new AbortController()
  const beforeCancel = await harness(t)
  const fromPre = await beforeCancel.handlers.get('agent/request-finish')({ agent: beforeCancel.agent, reason: CUT_REASON, signal: pre.signal }, gate.next)
  pre.abort()
  await fromPre.beforeResend()
  assert.equal(beforeCancel.calls.length, 0)
})

test('request-finish: a max-tokens reply at the requested cap, without maxTokens, defers to next()', async t => {
  const { handlers, calls, agent, probe } = await harness(t)
  const gate = counter()
  const handler = handlers.get('agent/request-finish')
  for (const reason of [{ kind: 'max-tokens' }, { kind: 'max-tokens', maxTokens: undefined }, { kind: 'max-tokens', other: 1024 }]) {
    assert.equal(await handler({ agent, reason, signal: SIGNAL }, gate.next), undefined, `reason ${JSON.stringify(reason)} must not retry`)
  }
  assert.equal(gate.calls, 3)
  assert.equal(calls.length, 0)
  assert.equal(probe.calls, 0)
})

test('request-finish: a lowered-cap cut does not retry when cancelled, nothing is compactable, or the budget is spent', async t => {
  const gate = counter()

  // Cancelled turn: next() before any probe or compaction.
  const aborted = new AbortController()
  aborted.abort()
  const live = await harness(t)
  assert.equal(await live.handlers.get('agent/request-finish')({ agent: live.agent, reason: CUT_REASON, signal: aborted.signal }, gate.next), undefined)
  assert.equal(live.probe.calls, 0)
  assert.equal(live.calls.length, 0)
  assert.equal(gate.calls, 1)

  // Nothing compactable: next(), and the budget is not consumed, so a later
  // cut on a session that has grown does retry.
  const empty = await harness(t, undefined, { compactable: false })
  assert.equal(await empty.handlers.get('agent/request-finish')({ agent: empty.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next), undefined)
  assert.equal(gate.calls, 2)
  assert.equal(empty.calls.length, 0)
  empty.probe.compactable = true
  const action = await empty.handlers.get('agent/request-finish')({ agent: empty.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next)
  assert.equal(action.kind, 'retry')
  await action.beforeResend()
  assert.equal(empty.calls.length, 1)

  // A throwing probe is treated as nothing compactable; the listener never throws.
  const broken = await harness(t, undefined, { compactable: () => { throw new Error('meter down') } })
  assert.equal(await broken.handlers.get('agent/request-finish')({ agent: broken.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next), undefined)
  assert.equal(broken.warnings.length, 1)
  assert.equal(gate.calls, 3)

  // The single retry already spent: the next cut goes to next() untouched.
  const second = await live.handlers.get('agent/request-finish')({ agent: live.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next)
  assert.equal(second.kind, 'retry')
  await second.beforeResend()
  assert.equal(live.calls.length, 1)
  const third = await live.handlers.get('agent/request-finish')({ agent: live.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next)
  assert.equal(third, undefined)
  assert.equal(live.calls.length, 1)
  assert.equal(gate.calls, 4)
})

test('a lowered-cap cut and a context overflow share one budget in both orders, reset when the model answers', async t => {
  const gate = counter()

  // Cut first: the resend is already committed and counted, so an overflow on
  // the same agent before the model answers gets no second retry.
  const cutFirst = await harness(t, () => null)
  const action = await cutFirst.handlers.get('agent/request-finish')({ agent: cutFirst.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next)
  assert.equal(action.kind, 'retry')
  assert.equal(await cutFirst.handlers.get('agent/request-finish')({ agent: cutFirst.agent, reason: OVERFLOW_REASON, signal: SIGNAL }, gate.next), undefined)
  assert.equal(cutFirst.calls.length, 0, 'overflow recovery must not compact once the budget is spent')
  assert.equal(gate.calls, 1)
  await action.beforeResend()
  assert.equal(cutFirst.calls.length, 1)

  // Overflow first: the cut on the same agent gets no retry.
  const overflowFirst = await harness(t)
  assert.deepEqual(await overflowFirst.handlers.get('agent/request-finish')({ agent: overflowFirst.agent, reason: OVERFLOW_REASON, signal: SIGNAL }, gate.next), { kind: 'retry' })
  assert.equal(await overflowFirst.handlers.get('agent/request-finish')({ agent: overflowFirst.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next), undefined)
  assert.equal(overflowFirst.calls.length, 1)
  assert.equal(gate.calls, 2)

  // A successful assistant message in the session restores both paths.
  overflowFirst.handlers.get('session/event')(overflowFirst.agent.session, { type: 'assistant/message' })
  assert.equal((await overflowFirst.handlers.get('agent/request-finish')({ agent: overflowFirst.agent, reason: CUT_REASON, signal: SIGNAL }, gate.next)).kind, 'retry')
  assert.equal(overflowFirst.calls.length, 1, 'cut compaction waits for beforeResend')
})

test('HippocampusCompaction.hasCompactableRange selects a range with nothing retained and never throws', () => {
  // seq 1 is the system head; everything after it is dialogue.
  const sessionOf = nodes => ({
    surface: { nodes },
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    eventAt: seq => ({ seq }),
    deriveEventMessage: event => ({ role: event.seq === 1 ? 'system' : 'user' }),
  })
  const make = (nodes, { measureThrows = false } = {}) => new HippocampusCompaction({
    measure: () => {
      if (measureThrows) throw new Error('meter down')
      return { totalTokens: nodes.length * 1000, nodes: nodes.map((seq, i) => ({ seq, tokens: 1000, heuristicTokens: 1000 })) }
    },
    compactionModule: { toolPairingBalancedBefore: () => true, toolPairingBalancedAfter: () => true },
  })
  // Only the system head: nothing to fold.
  assert.equal(make([1]).hasCompactableRange({ session: sessionOf([1]) }), false)
  // A user/assistant pair after the head is foldable at zero retention.
  assert.equal(make([1, 2, 3]).hasCompactableRange({ session: sessionOf([1, 2, 3]) }), true)
  assert.equal(make([1, 2], { measureThrows: true }).hasCompactableRange({ session: sessionOf([1, 2]) }), false)
})

test('CompartmentCompaction.hasCompactableRange accepts pending compartments or the checkpoint fallback', () => {
  const agent = { session: { id: 's1', surface: { nodes: [1, 2, 3] } } }
  let pending = []
  let storeThrows = false
  const store = { compartments: () => { if (storeThrows) throw new Error('db closed'); return pending } }
  let fallbackSays = false
  const fallback = { hasCompactableRange: () => fallbackSays }
  const engine = new CompartmentCompaction({ store, fallback })
  assert.equal(engine.hasCompactableRange(agent), false)
  fallbackSays = true
  assert.equal(engine.hasCompactableRange(agent), true)
  fallbackSays = false
  pending = [{ startSeq: 2, endSeq: 3 }]
  assert.equal(engine.hasCompactableRange(agent), true)
  pending = []
  storeThrows = true
  assert.equal(engine.hasCompactableRange(agent), false)
  fallbackSays = true
  assert.equal(engine.hasCompactableRange(agent), true)
})

test('isLoweredOutputCapFinish requires the lowered cap the runtime reports', () => {
  assert.equal(isLoweredOutputCapFinish({ kind: 'max-tokens', maxTokens: 1024 }), true)
  assert.equal(isLoweredOutputCapFinish({ kind: 'max-tokens' }), false)
  assert.equal(isLoweredOutputCapFinish({ kind: 'stop', maxTokens: 1024 }), false)
  assert.equal(isLoweredOutputCapFinish({ kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, maxTokens: 1024 }), false)
  assert.equal(isLoweredOutputCapFinish(undefined), false)
})

test('isContextOverflowFinish reads the failure code only from error and aborted finishes', () => {
  assert.equal(isContextOverflowFinish({ kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }), true)
  assert.equal(isContextOverflowFinish({ kind: 'aborted', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }), true)
  assert.equal(isContextOverflowFinish({ kind: 'error', failure: { code: 'RATE_LIMIT' } }), false)
  assert.equal(isContextOverflowFinish({ kind: 'stop' }), false)
  assert.equal(isContextOverflowFinish(undefined), false)
})
