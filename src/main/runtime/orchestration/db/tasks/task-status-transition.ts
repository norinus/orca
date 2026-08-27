import { OrchestrationError } from '../../orchestration-error'
import type { TaskRow, TaskStatus } from '../../types'
import { settleActiveDispatchesForTask } from '../dispatch-context/dispatch-completion'
import type { OrchestrationDb } from '../orchestration-db'
import { transitionLifecycleWithDb } from '../lifecycle-transition'

export function updateTaskStatus(
  this: OrchestrationDb,
  id: string,
  status: TaskStatus,
  result?: string
): TaskRow | undefined {
  const terminalStatus = status === 'completed' || status === 'failed'
  const requiresActiveDispatch = status === 'dispatched'
  const permitsActiveDispatch = terminalStatus || requiresActiveDispatch
  this.db.exec('SAVEPOINT update_task_status')
  try {
    const task = this.getTask(id)
    if (!task) {
      this.db.exec('RELEASE update_task_status')
      return undefined
    }
    const active = this.db
      .prepare(
        `SELECT id FROM dispatch_contexts
         WHERE task_id = ? AND status IN ('pending', 'dispatched')
         ORDER BY rowid DESC LIMIT 1`
      )
      .get(id) as { id: string } | undefined
    const activeWorker = terminalStatus
      ? (this.db
          .prepare(
            `SELECT active.id
             FROM dispatch_contexts active
             JOIN worker_dispatches worker ON worker.dispatch_id = active.id
             WHERE active.task_id = ? AND active.status IN ('pending', 'dispatched')
               AND worker.state NOT IN ('failed', 'succeeded', 'stopped', 'abandoned')
             ORDER BY active.rowid DESC LIMIT 1`
          )
          .get(id) as { id: string } | undefined)
      : undefined
    if (activeWorker) {
      throw new OrchestrationError(
        'task_not_startable',
        `Task ${id} cannot move to ${status} while supervised Dispatch ${activeWorker.id} is active; stop or settle its worker first.`,
        { taskId: id, dispatchId: activeWorker.id }
      )
    }
    if (requiresActiveDispatch && !active) {
      throw new OrchestrationError(
        'task_not_startable',
        `Task ${id} cannot move to dispatched without an active Dispatch.`,
        { taskId: id }
      )
    }
    if (active && !permitsActiveDispatch) {
      throw new OrchestrationError(
        'task_not_startable',
        `Task ${id} cannot move to ${status} while Dispatch ${active.id} is active.`,
        { taskId: id, dispatchId: active.id }
      )
    }
    if (task.status === status && result === undefined) {
      this.db.exec('RELEASE update_task_status')
      return task
    }
    try {
      transitionLifecycleWithDb(this.db, {
        entity: 'task',
        id,
        from: task.status,
        to: status,
        projection: {
          result: result ?? task.result,
          completed_at: terminalStatus ? new Date().toISOString() : task.completed_at
        },
        receipt: { kind: 'task_status', details: { result: result ?? null } }
      })
    } catch (error) {
      if (!(error instanceof OrchestrationError) || error.code !== 'lifecycle_conflict') {
        throw error
      }
      const current = this.getTask(id)
      // A concurrent writer may have already applied the requested status;
      // preserve idempotency for that race, but never hide an invalid edge.
      if (!current || current.status !== status) {
        throw error
      }
      this.db.exec('RELEASE update_task_status')
      return current
    }
    if (terminalStatus) {
      settleActiveDispatchesForTask(this, id, status, result)
    }
    if (status === 'completed') {
      this.promoteReadyTasks(id)
    }
    const updatedTask = this.getTask(id)
    this.db.exec('RELEASE update_task_status')
    return updatedTask
  } catch (error) {
    this.db.exec('ROLLBACK TO update_task_status')
    this.db.exec('RELEASE update_task_status')
    throw error
  }
}

export type TaskStatusTransitionMethods = {
  updateTaskStatus: typeof updateTaskStatus
}

export function attachTaskStatusTransition(ctor: { prototype: object }): void {
  Object.assign(ctor.prototype, { updateTaskStatus })
}
