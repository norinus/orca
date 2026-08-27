import {
  ORCHESTRATION_FLEET_PAGE_MAX,
  projectOrchestrationFleet,
  type FleetDurableWorker
} from '../../../../shared/orchestration-fleet-projection'
import type { WorkerTerminalListState } from '../../orchestration/worker-terminal-ownership'
import { OrchestrationError } from '../../orchestration/orchestration-error'
import { defineMethod, type RpcMethod } from '../core'
import {
  applyFederatedFleetObservations,
  readFederatedFleetSnapshots
} from './orchestration-federated-fleet-snapshot'
import {
  decodeWorkerListCursor,
  encodeWorkerListCursor,
  type WorkerListCursor
} from './orchestration-worker-list-cursor'
import { exposeWorkerTerminalResource } from './orchestration-worker-release-completion'
import {
  WORKER_TERMINAL_LIST_STATES,
  WorkerListParams
} from './orchestration-worker-release-schemas'

export const ORCHESTRATION_WORKER_LIST_METHOD: RpcMethod = defineMethod({
  name: 'orchestration.workerList',
  params: WorkerListParams,
  handler: async (params, { runtime }) => {
    const db = runtime.getOrchestrationDb()
    const limit = params.limit ?? ORCHESTRATION_FLEET_PAGE_MAX
    let cursor: WorkerListCursor | null = params.cursor
      ? decodeWorkerListCursor(params.cursor)
      : null
    if (params.cursor && !cursor) {
      const legacyKey = db.getWorkerTerminalOrderingKey(params.cursor)
      if (!legacyKey) {
        throw new OrchestrationError(
          'invalid_argument',
          `Unknown worker-list cursor ${params.cursor}.`
        )
      }
      const snapshot = db.getWorkerTerminalListingSnapshot(params.run)
      if (!snapshot) {
        return {
          workers: [],
          counts: {},
          page: { limit, total: 0, hasMore: false, nextCursor: null }
        }
      }
      cursor = { version: 2, snapshot, after: legacyKey }
    }
    const snapshot = cursor?.snapshot ?? db.getWorkerTerminalListingSnapshot(params.run)
    if (!snapshot) {
      return {
        workers: [],
        counts: {},
        page: { limit, total: 0, hasMore: false, nextCursor: null }
      }
    }
    const rows = db.listWorkerTerminalResources({
      runId: params.run,
      terminalState: params.terminalState,
      snapshot,
      after: cursor?.after,
      limit: limit + 1
    })
    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const authorityNow = Date.now()
    const durableWorkers: FleetDurableWorker[] = pageRows.map((row) => {
      const outcome = db.getAttemptOutcomeProjection(row.dispatchId, { home: authorityNow })
      return {
        ...row,
        outcome:
          outcome.taskOutcome === 'outcome_unknown'
            ? row.workerState === 'succeeded'
              ? 'succeeded'
              : row.workerState === 'failed'
                ? 'failed'
                : row.dispatchStatus === 'pending' || row.dispatchStatus === 'dispatched'
                  ? 'in_progress'
                  : outcome.taskOutcome
            : outcome.taskOutcome,
        resource: row.resource
          ? {
              id: row.resource.id,
              ownerDispatchId: row.resource.owner_dispatch_id,
              worktreeId: row.resource.worktree_id,
              paneKey: row.resource.pane_key,
              processIncarnation: row.resource.process_incarnation,
              endpointId: row.resource.endpoint_id,
              endpointIncarnation: row.resource.endpoint_incarnation,
              hostScope: row.resource.host_scope,
              ownershipState: row.resource.ownership_state,
              releaseState: row.resource.release_state,
              updatedAt: row.resource.updated_at
            }
          : null
      }
    })
    const fleet = projectOrchestrationFleet({
      workers: durableWorkers,
      statuses: runtime.getOrchestrationFleetAgentStatusSnapshot(),
      limit
    })
    const federated = params.includeRemote
      ? await readFederatedFleetSnapshots({
          runtime,
          db,
          dispatchIds: pageRows.map((row) => row.dispatchId)
        })
      : null
    if (federated) {
      applyFederatedFleetObservations(fleet, federated)
    }
    const nextRow = pageRows.at(-1)
    fleet.page = {
      limit,
      total: db.countWorkerTerminalResources({
        runId: params.run,
        terminalState: params.terminalState,
        snapshot
      }),
      hasMore,
      nextCursor:
        hasMore && nextRow
          ? encodeWorkerListCursor(
              'databaseId' in snapshot
                ? {
                    version: 2,
                    snapshot,
                    after: { createdAt: nextRow.createdAt, dispatchId: nextRow.dispatchId }
                  }
                : {
                    version: 1,
                    snapshot,
                    after: { createdAt: nextRow.createdAt, dispatchId: nextRow.dispatchId }
                  }
            )
          : null
    }
    const rowsByDispatchId = new Map(pageRows.map((row) => [row.dispatchId, row]))
    const workers = fleet.workers.map((projection) => {
      const row = rowsByDispatchId.get(projection.dispatchId)!
      return {
        dispatchId: row.dispatchId,
        taskId: row.taskId,
        runId: row.runId,
        workerState: row.workerState,
        dispatchStatus: row.dispatchStatus,
        agentTerminalHandle: row.agentTerminalHandle,
        terminalState: row.terminalState,
        resource: row.resource ? exposeWorkerTerminalResource(row.resource) : null,
        projection
      }
    })
    const counts: Partial<Record<WorkerTerminalListState, number>> = {}
    for (const state of WORKER_TERMINAL_LIST_STATES) {
      const count = db.countWorkerTerminalResources({
        runId: params.run,
        snapshot,
        terminalState: state
      })
      if (count > 0) {
        counts[state] = count
      }
    }
    return {
      workers,
      counts,
      page: fleet.page,
      ...(federated?.errors.length ? { partialHostErrors: federated.errors } : {})
    }
  }
})
