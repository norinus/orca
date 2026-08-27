import type {
  ORCHESTRATION_WORKER_READ_SOURCES,
  OrchestrationWorkerReadResult
} from '../../../../shared/orchestration-worker-output'
import { ORCHESTRATION_FEDERATION_STRUCTURED_READ_RUNTIME_CAPABILITY } from '../../../../shared/protocol-version'
import type { RuntimeStatus } from '../../../../shared/runtime-types'
import type { OrchestrationDb } from '../../orchestration/db'
import { OrchestrationError } from '../../orchestration/orchestration-error'
import { getOrchestrationPeerCapabilityCache } from '../../orchestration/orchestration-peer-capability-cache'
import type { FederatedDispatchRow } from '../../orchestration/types'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { readLegacyFederatedTerminal } from './orchestration-worker-legacy-federated-read'
import type { resolvePinnedFederatedServer } from './orchestration-worker-observation'

export async function readFederatedWorkerOutput(args: {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  server: ReturnType<typeof resolvePinnedFederatedServer>
  federated: FederatedDispatchRow
  dispatchId: string
  source: (typeof ORCHESTRATION_WORKER_READ_SOURCES)[number] | undefined
  cursor: string | number | undefined
  limit: number | undefined
}): Promise<unknown> {
  const capabilities = getOrchestrationPeerCapabilityCache(args.runtime)
  const capability = await capabilities.resolve({
    peerFingerprint: args.federated.peer_fingerprint,
    expectedRuntimeEpoch: args.federated.remote_runtime_epoch,
    capability: ORCHESTRATION_FEDERATION_STRUCTURED_READ_RUNTIME_CAPABILITY,
    probe: () =>
      args.runtime.callOrchestrationWorkerServer(
        args.server.environmentId,
        'status.get',
        undefined,
        15_000
      ) as Promise<RuntimeStatus>
  })
  args.db.updateFederatedDispatchRuntimeEpoch(args.dispatchId, capability.runtimeEpoch)
  if (!capability.supported) {
    const legacy = await readLegacy(args)
    args.db.updateFederatedDispatchRuntimeEpoch(args.dispatchId, legacy.remoteRuntimeEpoch)
    if (legacy.remoteRuntimeEpoch !== capability.runtimeEpoch) {
      capabilities.observeEpoch(args.federated.peer_fingerprint, legacy.remoteRuntimeEpoch)
    }
    return legacy
  }
  try {
    const remote = (await args.runtime.callOrchestrationWorkerServer(
      args.server.environmentId,
      'orchestration.federationReadOutput',
      {
        dispatchId: args.dispatchId,
        cursor: args.cursor,
        limit: args.limit,
        source: args.source
      },
      15_000
    )) as { runtimeEpoch: string; output: OrchestrationWorkerReadResult }
    capabilities.remember(
      args.federated.peer_fingerprint,
      remote.runtimeEpoch,
      ORCHESTRATION_FEDERATION_STRUCTURED_READ_RUNTIME_CAPABILITY,
      true
    )
    args.db.updateFederatedDispatchRuntimeEpoch(args.dispatchId, remote.runtimeEpoch)
    return {
      ...remote.output,
      server: { environmentId: args.server.environmentId, name: args.server.name },
      remoteRuntimeEpoch: remote.runtimeEpoch
    }
  } catch (error) {
    if (!(error instanceof OrchestrationError) || error.code !== 'method_not_found') {
      throw error
    }
    capabilities.remember(
      args.federated.peer_fingerprint,
      capability.runtimeEpoch,
      ORCHESTRATION_FEDERATION_STRUCTURED_READ_RUNTIME_CAPABILITY,
      false
    )
    return readLegacy(args)
  }
}

function readLegacy(args: Parameters<typeof readFederatedWorkerOutput>[0]) {
  return readLegacyFederatedTerminal({
    runtime: args.runtime,
    server: args.server,
    federated: args.federated,
    workerState: args.db.getWorkerDispatch(args.dispatchId)?.state ?? 'unknown',
    dispatchId: args.dispatchId,
    source: args.source,
    cursor: args.cursor,
    limit: args.limit
  })
}
