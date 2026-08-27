import { describeUnconfirmedAgentStop } from '../../../../shared/pty-liveness-verdict'
import type { RemoteDispatchAttachmentRow } from '../../orchestration/types'
import {
  captureWorkerOutputArchive,
  summarizeWorkerOutputArchive
} from '../../orchestration/worker-output-archive'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { readArchivedWorkerOutput } from './orchestration-worker-archive-read'
import { orchestrationTimestampToMs } from './orchestration-worker-output'
import type { inspectRemoteAttachment } from './orchestration-federation-attachment-observation'

const remoteArchiveResourceId = (dispatchId: string): string => `remote-attachment:${dispatchId}`

export async function readRemoteAttachmentArchive(args: {
  runtime: OrcaRuntimeService
  attachment: RemoteDispatchAttachmentRow
  source?: 'auto' | 'transcript' | 'terminal'
  cursor?: string | number
  limit?: number
  liveness?: 'live' | 'unverifiable' | 'exited'
}) {
  const archive = args.runtime
    .getOrchestrationDb()
    .getWorkerTerminalArchive(args.attachment.dispatch_id)
  if (!archive || !args.attachment.terminal_handle) {
    return null
  }
  return readArchivedWorkerOutput({
    db: args.runtime.getOrchestrationDb(),
    dispatchId: args.attachment.dispatch_id,
    workerState: args.attachment.state,
    resource: {
      id: remoteArchiveResourceId(args.attachment.dispatch_id),
      terminal_handle: args.attachment.terminal_handle,
      release_state: args.attachment.stage === 'released' ? 'released' : 'releasing'
    },
    source: args.source,
    cursor: args.cursor,
    limit: args.limit,
    liveness: args.liveness
  })
}

export async function releaseRemoteAttachment(args: {
  runtime: OrcaRuntimeService
  attachment: RemoteDispatchAttachmentRow
  observation: Awaited<ReturnType<typeof inspectRemoteAttachment>>
}): Promise<unknown> {
  const { runtime, attachment, observation } = args
  if (attachment.stage === 'released') {
    const archived = await readRemoteAttachmentArchive({
      runtime,
      attachment,
      liveness: 'exited'
    })
    const stored = runtime.getOrchestrationDb().getWorkerTerminalArchive(attachment.dispatch_id)
    return {
      dispatchId: attachment.dispatch_id,
      state: 'already_released',
      processAction: 'none',
      archive: stored ? summarizeWorkerOutputArchive(stored) : null,
      ...(archived ? { output: archived } : {})
    }
  }
  if (!observation.exact || !observation.terminal) {
    return {
      dispatchId: attachment.dispatch_id,
      state: 'release_unknown',
      processAction: 'none',
      lastError: `The execution host reports ${observation.status}; no terminal was closed.`
    }
  }
  const liveness =
    observation.status === 'unverifiable'
      ? 'unverifiable'
      : observation.status === 'exited'
        ? 'exited'
        : 'live'
  let output
  let archive
  try {
    const db = runtime.getOrchestrationDb()
    archive = db.getWorkerTerminalArchive(attachment.dispatch_id)
    if (!archive) {
      const captured = await captureWorkerOutputArchive({
        runtime,
        dispatchId: attachment.dispatch_id,
        terminalHandle: observation.terminal.handle,
        attachedAtMs: orchestrationTimestampToMs(attachment.created_at)
      })
      db.storeWorkerTerminalArchive({
        dispatchId: attachment.dispatch_id,
        resourceId: remoteArchiveResourceId(attachment.dispatch_id),
        kind: captured.kind,
        content: JSON.stringify(captured.content)
      })
      archive = db.getWorkerTerminalArchive(attachment.dispatch_id)
    }
    if (!archive || archive.resource_id !== remoteArchiveResourceId(attachment.dispatch_id)) {
      throw new Error('The execution host did not commit the worker output archive.')
    }
    output = await readRemoteAttachmentArchive({ runtime, attachment, liveness })
    if (!output) {
      throw new Error('The execution host could not reopen the committed worker output archive.')
    }
  } catch (error) {
    return {
      dispatchId: attachment.dispatch_id,
      state: 'retained',
      processAction: 'none',
      archive: null,
      lastError: error instanceof Error ? error.message : String(error)
    }
  }
  const archiveSummary = summarizeWorkerOutputArchive(archive)
  if (observation.status !== 'exited') {
    try {
      const close = await runtime.closeTerminal(observation.terminal.handle)
      if (!close.ptyKilled) {
        return {
          dispatchId: attachment.dispatch_id,
          state: 'release_unknown',
          processAction: 'closed_agent_terminal',
          lastError: describeUnconfirmedAgentStop(close),
          archive: archiveSummary,
          output
        }
      }
    } catch (error) {
      return {
        dispatchId: attachment.dispatch_id,
        state: 'release_unknown',
        processAction: 'none',
        lastError: error instanceof Error ? error.message : String(error),
        archive: archiveSummary,
        output
      }
    }
  }
  runtime.getOrchestrationDb().recordRemoteAttachmentStage({
    dispatchId: attachment.dispatch_id,
    stage: 'released'
  })
  return {
    dispatchId: attachment.dispatch_id,
    state: 'released',
    processAction:
      observation.status === 'exited' ? 'closed_exited_terminal' : 'closed_agent_terminal',
    archive: archiveSummary,
    output
  }
}
