import { describe, expect, it, vi } from 'vitest'
import { ORCHESTRATION_FEDERATION_FLEET_SNAPSHOT_RUNTIME_CAPABILITY } from '../../../../shared/protocol-version'
import type { OrcaRuntimeService } from '../../orca-runtime'
import type { OrchestrationDb } from '../../orchestration/db'
import type { FederatedDispatchRow } from '../../orchestration/types'
import { readFederatedFleetSnapshots } from './orchestration-federated-fleet-snapshot'

describe('federated fleet snapshots', () => {
  it('partitions a repointed environment by pinned peer identity', async () => {
    const dispatches = new Map([
      ['dispatch-a', federatedDispatch('dispatch-a', 'peer-a', 'epoch-a')],
      ['dispatch-b', federatedDispatch('dispatch-b', 'peer-b', 'epoch-b')]
    ])
    const updateFederatedDispatchRuntimeEpoch = vi.fn()
    const db = {
      getFederatedDispatch: (dispatchId: string) => dispatches.get(dispatchId),
      updateFederatedDispatchRuntimeEpoch
    } as unknown as OrchestrationDb
    const callOrchestrationWorkerServer = vi.fn(
      async (_environmentId: string, method: string, params: unknown) => {
        if (method === 'status.get') {
          return runtimeStatus('epoch-b')
        }
        expect(method).toBe('orchestration.federationFleetSnapshot')
        const dispatchIds = (params as { dispatchIds: string[] }).dispatchIds
        return {
          runtimeEpoch: 'epoch-b',
          items: dispatchIds.map((dispatchId) => ({
            dispatchId,
            observation: { status: 'live' as const, exactWorker: true }
          }))
        }
      }
    )
    const runtime = {
      resolveOrchestrationWorkerServer: () => ({
        environmentId: 'environment-repointed',
        name: 'repointed',
        peerFingerprint: 'peer-b'
      }),
      callOrchestrationWorkerServer
    } as unknown as OrcaRuntimeService

    const result = await readFederatedFleetSnapshots({
      runtime,
      db,
      dispatchIds: ['dispatch-a', 'dispatch-b']
    })

    expect(result.errors).toEqual([
      expect.objectContaining({
        environmentId: 'environment-repointed',
        code: 'host_unavailable',
        dispatchIds: ['dispatch-a']
      })
    ])
    expect(result.observations.get('dispatch-a')).toBeUndefined()
    expect(result.observations.get('dispatch-b')).toEqual({ status: 'live', exactWorker: true })
    expect(callOrchestrationWorkerServer).toHaveBeenCalledWith(
      'environment-repointed',
      'orchestration.federationFleetSnapshot',
      { dispatchIds: ['dispatch-b'] },
      expect.any(Number)
    )
    expect(updateFederatedDispatchRuntimeEpoch).toHaveBeenCalledWith('dispatch-b', 'epoch-b')
    expect(updateFederatedDispatchRuntimeEpoch).not.toHaveBeenCalledWith(
      'dispatch-a',
      expect.any(String)
    )
  })
})

function federatedDispatch(
  dispatchId: string,
  peerFingerprint: string,
  remoteRuntimeEpoch: string
): FederatedDispatchRow {
  return {
    dispatch_id: dispatchId,
    environment_id: 'environment-repointed',
    environment_name: 'repointed',
    peer_fingerprint: peerFingerprint,
    remote_runtime_epoch: remoteRuntimeEpoch,
    protocol_version: 3,
    remote_worktree_id: null,
    remote_terminal_handle: null,
    to_home_imported_sequence: 0,
    to_home_acknowledged_sequence: 0,
    created_at: '2026-08-27 00:00:00',
    updated_at: '2026-08-27 00:00:00'
  }
}

function runtimeStatus(runtimeId: string) {
  return {
    runtimeId,
    capabilities: [ORCHESTRATION_FEDERATION_FLEET_SNAPSHOT_RUNTIME_CAPABILITY],
    rendererGraphEpoch: 0,
    graphStatus: 'ready' as const,
    authoritativeWindowId: null,
    liveTabCount: 0,
    liveLeafCount: 0
  }
}
