import { afterEach, describe, expect, it } from 'vitest'
import type Database from '../../../sqlite/sync-database'
import { OrchestrationDb } from '../../orchestration/db'
import { OrcaRuntimeService } from '../../orca-runtime'
import { encodeWorkerListCursor } from './orchestration-worker-list-cursor'
import { ORCHESTRATION_WORKER_LIST_METHOD } from './orchestration-worker-list-method'

type WorkerListResult = {
  workers: { dispatchId: string }[]
  page: { total: number; hasMore: boolean; nextCursor: string | null }
}

describe('orchestration worker-list pagination', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => db?.close())

  it('excludes later same-second rows that sort between snapshot cursors', async () => {
    db = new OrchestrationDb(':memory:')
    const runtime = new OrcaRuntimeService()
    runtime.setOrchestrationDb(db)
    const run = db.createRun({
      objective: 'Stable worker inventory',
      coordinatorHandle: 'term-coordinator',
      coordinatorPaneKey: 'tab-coordinator:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    })
    insertDispatch(db, run.id, 'dispatch-a')
    insertDispatch(db, run.id, 'dispatch-z')

    const first = await callWorkerList(runtime, { run: run.id, limit: 1 })
    expect(first.workers.map((worker) => worker.dispatchId)).toEqual(['dispatch-a'])
    expect(first.page).toMatchObject({ total: 2, hasMore: true })
    expect(first.page.nextCursor).toEqual(expect.any(String))

    insertDispatch(db, run.id, 'dispatch-m')

    const second = await callWorkerList(runtime, {
      run: run.id,
      limit: 1,
      cursor: first.page.nextCursor
    })
    expect(second.workers.map((worker) => worker.dispatchId)).toEqual(['dispatch-z'])
    expect(second.page).toEqual({ total: 2, limit: 1, hasMore: false, nextCursor: null })
  })

  it('continues a version-one snapshot cursor from an older runtime', async () => {
    db = new OrchestrationDb(':memory:')
    const runtime = new OrcaRuntimeService()
    runtime.setOrchestrationDb(db)
    const run = db.createRun({
      objective: 'Compatible worker inventory',
      coordinatorHandle: 'term-coordinator',
      coordinatorPaneKey: 'tab-coordinator:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    })
    insertDispatch(db, run.id, 'dispatch-a')
    insertDispatch(db, run.id, 'dispatch-z')
    const cursor = encodeWorkerListCursor({
      version: 1,
      snapshot: { createdAt: '2026-08-27 00:00:00', dispatchId: 'dispatch-z' },
      after: { createdAt: '2026-08-27 00:00:00', dispatchId: 'dispatch-a' }
    })

    const page = await callWorkerList(runtime, { run: run.id, limit: 1, cursor })

    expect(page.workers.map((worker) => worker.dispatchId)).toEqual(['dispatch-z'])
    expect(page.page).toEqual({ total: 2, limit: 1, hasMore: false, nextCursor: null })
  })
})

async function callWorkerList(
  runtime: OrcaRuntimeService,
  params: Record<string, unknown>
): Promise<WorkerListResult> {
  const parsed = ORCHESTRATION_WORKER_LIST_METHOD.params?.parse(params)
  return (await ORCHESTRATION_WORKER_LIST_METHOD.handler(parsed, { runtime })) as WorkerListResult
}

function insertDispatch(db: OrchestrationDb, runId: string, dispatchId: string): void {
  const task = db.createTask({ spec: dispatchId, runId })
  sqliteFor(db)
    .prepare(
      `INSERT INTO dispatch_contexts (
         id, run_id, task_id, assignee_handle, status, created_at
       ) VALUES (?, ?, ?, ?, 'dispatched', '2026-08-27 00:00:00')`
    )
    .run(dispatchId, runId, task.id, `term-${dispatchId}`)
}

function sqliteFor(db: OrchestrationDb): Database.Database {
  return (db as unknown as { db: Database.Database }).db
}
