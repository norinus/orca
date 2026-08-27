import { ORCHESTRATION_FEDERATION_RELEASE_ARCHIVE_RUNTIME_CAPABILITY } from '../../../../shared/protocol-version'
import type { RuntimeStatus } from '../../../../shared/runtime-types'
import { getOrchestrationPeerCapabilityCache } from '../../orchestration/orchestration-peer-capability-cache'
import { OrchestrationError } from '../../orchestration/orchestration-error'
import type { FederatedDispatchRow } from '../../orchestration/types'
import type { OrcaRuntimeService } from '../../orca-runtime'
import type { WorkerReleaseReceipt } from './orchestration-worker-release-completion'
import type { resolvePinnedFederatedServer } from './orchestration-worker-observation'

type RemoteReleaseReceipt = Omit<WorkerReleaseReceipt, 'archive'> & {
  archive?: WorkerReleaseReceipt['archive']
  output?: { source?: string }
}

export async function releaseFederatedWorker(args: {
  runtime: OrcaRuntimeService
  server: ReturnType<typeof resolvePinnedFederatedServer>
  federated: FederatedDispatchRow
  dispatchId: string
  requestId: string
}): Promise<WorkerReleaseReceipt & { remoteOutput?: unknown }> {
  const cache = getOrchestrationPeerCapabilityCache(args.runtime)
  const capability = await cache.resolve({
    peerFingerprint: args.federated.peer_fingerprint,
    expectedRuntimeEpoch: args.federated.remote_runtime_epoch,
    capability: ORCHESTRATION_FEDERATION_RELEASE_ARCHIVE_RUNTIME_CAPABILITY,
    probe: () =>
      args.runtime.callOrchestrationWorkerServer(
        args.server.environmentId,
        'status.get',
        undefined,
        15_000
      ) as Promise<RuntimeStatus>
  })
  args.runtime
    .getOrchestrationDb()
    .updateFederatedDispatchRuntimeEpoch(args.dispatchId, capability.runtimeEpoch)
  if (!capability.supported) {
    return unsupported(args.dispatchId)
  }
  try {
    const remote = (await args.runtime.callOrchestrationWorkerServer(
      args.server.environmentId,
      'orchestration.federationRelease',
      { dispatchId: args.dispatchId },
      30_000,
      { orchestrationRequestId: args.requestId }
    )) as RemoteReleaseReceipt
    const receipt = {
      dispatchId: args.dispatchId,
      state: remote.state,
      reason: remote.reason,
      processAction: remote.processAction,
      archive: remote.archive ?? null,
      recovery: remote.recovery,
      lastError: remote.lastError,
      ...(remote.output ? { remoteOutput: remote.output } : {})
    }
    // A confirmed execution-host release must be reflected locally as well.
    // Keep this idempotent so a retry after a lost response converges the home
    // projection without issuing another terminal close.
    if (remote.state === 'released' || remote.state === 'already_released') {
      applyConfirmedFederatedReleaseHomeProjection(args.runtime, args.dispatchId)
    }
    return receipt
  } catch (error) {
    if (error instanceof OrchestrationError && error.code === 'method_not_found') {
      cache.remember(
        args.federated.peer_fingerprint,
        capability.runtimeEpoch,
        ORCHESTRATION_FEDERATION_RELEASE_ARCHIVE_RUNTIME_CAPABILITY,
        false
      )
      return unsupported(args.dispatchId)
    }
    return {
      dispatchId: args.dispatchId,
      state: 'release_unknown',
      processAction: 'none',
      archive: null,
      lastError: error instanceof Error ? error.message : String(error),
      recovery:
        'The execution host did not acknowledge release; reconnect and retry worker-release with a fresh request ID (omit --retry-request to let the CLI generate one). Reusing the prior request ID only replays this release_unknown receipt. Do not infer process exit.'
    }
  }
}

function applyConfirmedFederatedReleaseHomeProjection(
  runtime: OrcaRuntimeService,
  dispatchId: string
): void {
  const db = runtime.getOrchestrationDb()
  db.db.exec('SAVEPOINT federated_release_home_projection')
  try {
    const worker = db.getWorkerDispatch(dispatchId)
    if (worker && (worker.agent_terminal_handle !== null || worker.stage !== 'released')) {
      // Keep the worker lifecycle state (ready/succeeded/failed) intact; release
      // is terminal cleanup, not a worker outcome.
      db.transitionLifecycle({
        entity: 'worker',
        id: dispatchId,
        from: worker.state,
        to: worker.state,
        projection: {
          stage: 'released',
          agent_terminal_handle: null,
          updated_at: new Date().toISOString()
        },
        receipt: { kind: 'federated_release_confirmed' }
      })
    }
    // The remote handle is an execution-host fact; clear it after confirmation
    // so a subsequent home read cannot route another close to a stale handle.
    db.db
      .prepare(
        `UPDATE federated_dispatches
         SET remote_terminal_handle = NULL, updated_at = datetime('now')
         WHERE dispatch_id = ?`
      )
      .run(dispatchId)
    db.db.exec('RELEASE federated_release_home_projection')
  } catch (error) {
    db.db.exec('ROLLBACK TO federated_release_home_projection')
    db.db.exec('RELEASE federated_release_home_projection')
    throw error
  }
}

function unsupported(dispatchId: string): WorkerReleaseReceipt {
  return {
    dispatchId,
    state: 'retained',
    reason: 'federation_unsupported',
    processAction: 'none',
    archive: null,
    recovery: 'The connected worker server does not advertise remote release; inspect it directly.'
  }
}
