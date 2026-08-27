import type Database from '../../../sqlite/sync-database'
import { OrchestrationError } from '../orchestration-error'
import type { OrchestrationDb } from './orchestration-db'
import { generateId } from './generated-id'

/**
 * The single write boundary for Task, Dispatch, and supervised worker state.
 *
 * This function deliberately does not open or commit a transaction. Callers
 * often compose several projections (and a mailbox effect) in one transaction;
 * keeping the boundary neutral makes the receipt and projection atomic with
 * that caller-owned transaction.
 */
export type LifecycleEntity = 'task' | 'dispatch' | 'worker'

export type LifecycleTransitionParams = {
  entity: LifecycleEntity
  id: string
  from: string | readonly string[]
  to: string
  /** Additional legacy projection columns written with the state change. */
  projection?: Record<string, string | number | null>
  /** Stable event name and optional details retained for replay/audit. */
  receipt?: { kind?: string; details?: unknown }
  /** Narrow exception for a worker report correcting an unobserved prompt start. */
  correction?: 'unobserved_prompt_report'
}

const ENTITY_TABLE: Record<LifecycleEntity, { table: string; id: string; state: string }> = {
  task: { table: 'tasks', id: 'id', state: 'status' },
  dispatch: { table: 'dispatch_contexts', id: 'id', state: 'status' },
  worker: { table: 'worker_dispatches', id: 'dispatch_id', state: 'state' }
}

/** Explicit lifecycle graph; terminal states intentionally have no outgoing edges. */
const LEGAL_TRANSITIONS: Record<LifecycleEntity, Record<string, readonly string[]>> = {
  task: {
    // Pending tasks can be manually resolved even when dependencies remain
    // blocked; this was part of the public Task-status contract.
    pending: ['pending', 'ready', 'completed', 'failed', 'blocked'],
    ready: ['ready', 'dispatched', 'completed', 'failed', 'blocked'],
    dispatched: ['dispatched', 'completed', 'failed', 'blocked', 'ready'],
    blocked: ['blocked', 'ready', 'dispatched', 'failed'],
    completed: ['completed'],
    failed: ['failed', 'dispatched']
  },
  dispatch: {
    pending: ['pending', 'dispatched', 'completed', 'failed', 'circuit_broken'],
    dispatched: ['dispatched', 'completed', 'failed', 'circuit_broken'],
    completed: ['completed'],
    failed: ['failed'],
    circuit_broken: ['circuit_broken']
  },
  worker: {
    starting: ['starting', 'ready', 'start_unknown', 'failed', 'stopping', 'stopped', 'abandoned'],
    start_unknown: ['start_unknown', 'ready', 'failed', 'stopping', 'stopped', 'abandoned'],
    ready: ['ready', 'succeeded', 'failed', 'stopping', 'abandoned'],
    stopping: ['stopping', 'stopped', 'stop_unknown', 'ready', 'abandoned'],
    stop_unknown: ['stop_unknown', 'stopped', 'abandoned'],
    succeeded: ['succeeded'],
    failed: ['failed'],
    stopped: ['stopped'],
    abandoned: ['abandoned']
  }
}

// Keep this allow-list narrow: projection values are bound parameters, while
// column names are interpolated into SQL.
const PROJECTION_COLUMNS = new Set([
  'result',
  'completed_at',
  'last_failure',
  'failure_count',
  'capability_revoked_at',
  'termination_reason',
  'stage',
  'worktree_id',
  'agent_terminal_handle',
  'setup_state',
  'effects',
  'residual_resources',
  'last_error',
  'updated_at',
  'runtime_epoch'
])

export type LifecycleTransitionReceipt = {
  id: string
  entity: LifecycleEntity
  entity_id: string
  from_state: string
  to_state: string
  kind: string
  details: string | null
  created_at: string
}

export function transitionLifecycle(
  this: OrchestrationDb,
  params: LifecycleTransitionParams
): { changed: boolean; receipt?: LifecycleTransitionReceipt } {
  return transitionLifecycleWithDb(this.db, params)
}

/** DB-shaped variant used by low-level writers and tests. */
export function transitionLifecycleWithDb(
  db: Database.Database,
  params: LifecycleTransitionParams
): { changed: boolean; receipt?: LifecycleTransitionReceipt } {
  const entity = ENTITY_TABLE[params.entity]
  const allowed = Array.isArray(params.from) ? params.from : [params.from]
  const current = db
    .prepare(`SELECT ${entity.state} AS state FROM ${entity.table} WHERE ${entity.id} = ?`)
    .get(params.id) as { state: string } | undefined
  if (!current) {
    throw new OrchestrationError(
      'lifecycle_not_found',
      `${params.entity} ${params.id} was not found.`,
      {
        entity: params.entity,
        id: params.id
      }
    )
  }
  if (!allowed.includes(current.state)) {
    throw new OrchestrationError(
      'lifecycle_conflict',
      `${params.entity} ${params.id} is ${current.state}; expected ${allowed.join(' or ')}.`,
      { entity: params.entity, id: params.id, state: current.state }
    )
  }
  const legal = LEGAL_TRANSITIONS[params.entity][current.state] ?? []
  const promptReportCorrection =
    params.correction === 'unobserved_prompt_report' &&
    current.state === 'failed' &&
    ((params.entity === 'task' && params.to === 'completed') ||
      (params.entity === 'dispatch' && params.to === 'completed') ||
      (params.entity === 'worker' && params.to === 'succeeded'))
  if (!legal.includes(params.to) && !promptReportCorrection) {
    throw new OrchestrationError(
      'lifecycle_conflict',
      `${params.entity} ${params.id} cannot transition from ${current.state} to ${params.to}.`,
      { entity: params.entity, id: params.id, state: current.state, to: params.to }
    )
  }

  const projection = Object.entries(params.projection ?? {})
  for (const [column] of projection) {
    if (!PROJECTION_COLUMNS.has(column)) {
      throw new Error(`Unsupported lifecycle projection column: ${column}`)
    }
  }
  const assignments = [`${entity.state} = ?`, ...projection.map(([column]) => `${column} = ?`)]
  const values: unknown[] = [
    params.to,
    ...projection.map(([, value]) => value),
    params.id,
    ...allowed
  ]
  const result = db
    .prepare(
      `UPDATE ${entity.table} SET ${assignments.join(', ')}
       WHERE ${entity.id} = ? AND ${entity.state} IN (${allowed.map(() => '?').join(', ')})`
    )
    .run(...(values as (string | number | bigint | null)[]))
  if (result.changes !== 1) {
    throw new OrchestrationError(
      'lifecycle_conflict',
      `${params.entity} ${params.id} changed while transitioning.`
    )
  }

  const receipt = appendLifecycleTransitionReceipt(db, {
    entity: params.entity,
    entityId: params.id,
    fromState: current.state,
    toState: params.to,
    kind: params.receipt?.kind,
    details: params.receipt?.details
  })
  return { changed: true, receipt }
}

export function appendLifecycleTransitionReceipt(
  db: Database.Database,
  params: {
    entity: LifecycleEntity
    entityId: string
    fromState: string
    toState: string
    kind?: string
    details?: unknown
  }
): LifecycleTransitionReceipt {
  const receiptId = generateId('lcr')
  db.prepare(
    `INSERT INTO lifecycle_transition_receipts
       (id, entity, entity_id, from_state, to_state, kind, details)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    receiptId,
    params.entity,
    params.entityId,
    params.fromState,
    params.toState,
    params.kind ?? 'lifecycle_transition',
    params.details === undefined ? null : JSON.stringify(params.details)
  )
  return db
    .prepare('SELECT * FROM lifecycle_transition_receipts WHERE id = ?')
    .get(receiptId) as LifecycleTransitionReceipt
}

export function getLifecycleTransitionReceipts(
  this: OrchestrationDb,
  entity: LifecycleEntity,
  entityId: string
): LifecycleTransitionReceipt[] {
  return this.db
    .prepare(
      `SELECT * FROM lifecycle_transition_receipts
       WHERE entity = ? AND entity_id = ? ORDER BY rowid`
    )
    .all(entity, entityId) as LifecycleTransitionReceipt[]
}

export type LifecycleTransitionMethods = {
  transitionLifecycle: typeof transitionLifecycle
  getLifecycleTransitionReceipts: typeof getLifecycleTransitionReceipts
}

export function attachLifecycleTransition(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, { transitionLifecycle, getLifecycleTransitionReceipts })
}
