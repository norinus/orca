import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORCHESTRATION_CONTRACT_VERSION } from '../../../shared/protocol-version'
import type { OrchestrationDb } from '../orchestration/db'
import type { OrcaRuntimeService } from '../orca-runtime'
import type { RpcRequest } from './core'
import { RpcDispatcher } from './dispatcher'
import { ORCHESTRATION_METHODS } from './methods/orchestration'
import { createOrchestrationRpcHarness } from './methods/orchestration-rpc-test-harness'

describe('orchestration commit-notify recovery', () => {
  const harness = createOrchestrationRpcHarness()

  afterEach(() => harness.cleanup())

  function request(
    rpcId: string,
    mutationId: string,
    method: 'orchestration.send' | 'orchestration.reply',
    params: Record<string, unknown>
  ): RpcRequest {
    return {
      id: rpcId,
      authToken: 'test-token',
      method,
      params,
      orchestrationContractVersion: ORCHESTRATION_CONTRACT_VERSION,
      orchestrationRequestId: mutationId
    }
  }

  function createReadyLocalWorker(
    db: OrchestrationDb,
    taskId: string,
    workerPaneKey = 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  ) {
    const started = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskId,
      startOptions: {}
    })
    const capability = db.prepareStartingWorkerAuthority({
      dispatchId: started.dispatch.id,
      handle: 'term_worker',
      paneKey: workerPaneKey,
      processIncarnation: 'runtime_test:term_worker:1',
      worktreeId: 'repo::worker',
      effects: [],
      setupState: 'not_applicable'
    })
    db.markWorkerDispatchReady(started.dispatch.id)
    return { dispatch: db.getDispatchContextById(started.dispatch.id)!, capability }
  }

  async function throwAfterCommitAndReplay(
    dispatcher: RpcDispatcher,
    runtime: OrcaRuntimeService,
    first: RpcRequest,
    retryRpcId: string
  ) {
    vi.spyOn(runtime, 'notifyMessageArrived').mockImplementationOnce(() => {
      throw new Error('injected notification failure')
    })

    const failed = await dispatcher.dispatch(first)
    const replayed = await dispatcher.dispatch({ ...first, id: retryRpcId })

    expect(failed).toMatchObject({ ok: false, error: { code: 'runtime_error' } })
    expect(replayed).toMatchObject({
      ok: true,
      result: { mutation: { requestId: first.orchestrationRequestId, replayed: true } }
    })
    return replayed as { result: Record<string, unknown> }
  }

  it('replays one Run send after notification throws post-commit', async () => {
    const { db, runtime, activeRunId } = harness.setup()
    const dispatcher = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
    const replayed = await throwAfterCommitAndReplay(
      dispatcher,
      runtime,
      request('rpc_run_send', 'mutation_run_send', 'orchestration.send', {
        from: 'term_coord',
        to: `run:${activeRunId}`,
        subject: 'one durable Run message'
      }),
      'rpc_run_send_retry'
    )

    const messages = db.getInbox(100)
    expect(messages).toHaveLength(1)
    expect(replayed.result).toMatchObject({ message: { id: messages[0]?.id } })
  })

  it('replays one Dispatch send after notification throws post-commit', async () => {
    const { db, runtime } = harness.setup()
    const task = db.createTask({ spec: 'Receive exact control mail' })
    const { dispatch } = createReadyLocalWorker(db, task.id)
    const dispatcher = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
    const replayed = await throwAfterCommitAndReplay(
      dispatcher,
      runtime,
      request('rpc_dispatch_send', 'mutation_dispatch_send', 'orchestration.send', {
        from: 'term_coord',
        to: `dispatch:${dispatch.id}`,
        subject: 'one durable Dispatch message'
      }),
      'rpc_dispatch_send_retry'
    )

    const messages = db.getUnreadMessages(`dispatch:${dispatch.id}`)
    expect(messages).toHaveLength(1)
    expect(replayed.result).toMatchObject({ message: { id: messages[0]?.id } })
  })

  it('replays one generic reply after notification throws post-commit', async () => {
    const { db, runtime, activeRunId } = harness.setup()
    const original = db.insertMessage({
      from: 'term_worker',
      to: `run:${activeRunId}`,
      subject: 'Need a generic answer',
      runId: activeRunId
    })
    const dispatcher = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
    const replayed = await throwAfterCommitAndReplay(
      dispatcher,
      runtime,
      request('rpc_generic_reply', 'mutation_generic_reply', 'orchestration.reply', {
        id: original.id,
        body: 'One durable answer',
        from: 'term_coord'
      }),
      'rpc_generic_reply_retry'
    )

    const replies = db.getInbox(100).filter((message) => message.thread_id === original.id)
    expect(replies).toHaveLength(1)
    expect(replayed.result).toMatchObject({ message: { id: replies[0]?.id } })
  })

  it('replays worker settlement without applying lifecycle state twice', async () => {
    const { db, runtime } = harness.setup()
    const workerPaneKey = 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    vi.mocked(runtime.getTerminalPaneKey).mockImplementation((handle) =>
      handle === 'term_worker'
        ? workerPaneKey
        : handle === 'term_coord'
          ? harness.coordinatorPaneKey
          : null
    )
    const task = db.createTask({ spec: 'Settle once' })
    const { dispatch, capability } = createReadyLocalWorker(db, task.id, workerPaneKey)
    const dispatcher = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
    const workerDone = request('rpc_worker_done', 'mutation_worker_done', 'orchestration.send', {
      from: 'term_worker',
      subject: 'Done',
      type: 'worker_done',
      payload: JSON.stringify({
        taskId: task.id,
        dispatchId: dispatch.id,
        outcome: 'succeeded'
      })
    })
    workerDone.orchestrationCapability = capability
    const replayed = await throwAfterCommitAndReplay(
      dispatcher,
      runtime,
      workerDone,
      'rpc_worker_done_retry'
    )

    expect(db.getTask(task.id)?.status).toBe('completed')
    expect(db.getDispatchContextById(dispatch.id)?.status).toBe('completed')
    expect(db.getInbox(100).filter((message) => message.type === 'worker_done')).toHaveLength(1)
    expect(replayed.result).toMatchObject({ lifecycle: { action: 'completed' } })
  })

  it('replays one federated enqueue after the relay wake throws post-commit', async () => {
    const { db, runtime } = harness.setup()
    const task = db.createTask({ spec: 'Receive federated control mail' })
    const started = db.createStartingWorkerDispatch({
      creator: { kind: 'system' },
      maxDepth: Number.MAX_SAFE_INTEGER,
      taskId: task.id,
      startOptions: {},
      federation: {
        environmentId: 'environment_worker',
        environmentName: 'worker',
        peerFingerprint: 'worker-peer',
        protocolVersion: 2
      }
    })
    db.markWorkerDispatchReady(started.dispatch.id)
    vi.spyOn(runtime, 'ensureOrchestrationFederationRelay').mockImplementationOnce(() => {
      throw new Error('injected relay wake failure')
    })
    const dispatcher = new RpcDispatcher({ runtime, methods: ORCHESTRATION_METHODS })
    const first = request('rpc_federated_send', 'mutation_federated_send', 'orchestration.send', {
      from: 'term_coord',
      to: `dispatch:${started.dispatch.id}`,
      subject: 'One durable relay item'
    })

    const failed = await dispatcher.dispatch(first)
    const replayed = await dispatcher.dispatch({ ...first, id: 'rpc_federated_send_retry' })

    expect(failed).toMatchObject({ ok: false, error: { code: 'runtime_error' } })
    expect(replayed).toMatchObject({
      ok: true,
      result: {
        relay: { dispatchId: started.dispatch.id, accepted: true },
        mutation: { requestId: 'mutation_federated_send', replayed: true }
      }
    })
    expect(db.listPendingFederationRelay(started.dispatch.id, 'to_worker')).toHaveLength(1)
  })
})
