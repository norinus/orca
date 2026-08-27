import type { OrchestrationDb } from './db'
import {
  shouldReleaseOrchestrationPointer,
  type OrchestrationMessageWaiter
} from './mailbox-pointer-eligibility'
import type { OrchestrationMailboxLeaf, OrchestrationMailboxOwner } from './mailbox-owner'
import type {
  OrchestrationMailboxDeliveryFlight,
  OrchestrationMailboxPointerState
} from './mailbox-pointer-state'

type PointerSubmitDependencies<TWaiter extends OrchestrationMessageWaiter> = {
  mailboxOwner: OrchestrationMailboxOwner
  state: OrchestrationMailboxPointerState
  getDb: () => OrchestrationDb | null
  resolveSubmitTarget: (
    leaf: OrchestrationMailboxLeaf,
    ptyId: string
  ) => OrchestrationMailboxPointerSubmitTarget | null
  getMessageWaiters: (mailboxHandle: string) => ReadonlySet<TWaiter> | undefined
  isLeafPtyProvenAbsent: (ptyId: string) => Promise<boolean>
  writePty: (ptyId: string, data: string) => boolean | Promise<boolean>
  settle: (ptyId: string, flight: OrchestrationMailboxDeliveryFlight) => void
  redrive: (mailboxHandle: string, force?: boolean) => void
}

export type OrchestrationMailboxPointerSubmitTarget = {
  leaf: OrchestrationMailboxLeaf
  terminalHandle: string
  processIncarnation: string
}

export function submitOrchestrationMailboxPointer<TWaiter extends OrchestrationMessageWaiter>(
  deps: PointerSubmitDependencies<TWaiter>,
  input: {
    leaf: OrchestrationMailboxLeaf
    mailboxHandle: string
    messages: readonly { id: string; type: string }[]
    newestSequence: number
    ptyId: string
    flight: OrchestrationMailboxDeliveryFlight
    expectedTarget: OrchestrationMailboxPointerSubmitTarget
  }
): void {
  let clearAndRedrive = false
  let redriveClearedPointer = true
  let submitted = false
  let releaseWithoutRedrive = false
  let finalizeReservation = true
  void deps
    .isLeafPtyProvenAbsent(input.ptyId)
    .then(async (absent) => {
      if (absent) {
        clearAndRedrive = true
        return
      }
      if (!deps.state.isCurrentFlight(input.ptyId, input.flight)) {
        finalizeReservation = false
        return
      }
      const target = deps.resolveSubmitTarget(input.leaf, input.ptyId)
      const exactTarget =
        target?.terminalHandle === input.expectedTarget.terminalHandle &&
        target.processIncarnation === input.expectedTarget.processIncarnation
          ? target
          : null
      const sameMailbox =
        exactTarget &&
        deps.mailboxOwner.resolve(exactTarget.leaf, undefined, {
          terminalHandle: exactTarget.terminalHandle
        }) === input.mailboxHandle
      const idleLive =
        exactTarget?.leaf.lastAgentStatus === 'idle' && exactTarget.leaf.lastAgentStatusObservedLive
      if (!exactTarget?.leaf.writable || !sameMailbox || !idleLive) {
        clearAndRedrive = true
      } else {
        if (
          shouldReleaseOrchestrationPointer(
            deps.getDb(),
            input.mailboxHandle,
            input.messages,
            deps.getMessageWaiters(input.mailboxHandle)
          )
        ) {
          releaseWithoutRedrive = true
        } else {
          submitted = await deps.writePty(input.ptyId, '\r')
          clearAndRedrive = !submitted
          redriveClearedPointer = submitted
        }
      }
    })
    .catch(() => {
      clearAndRedrive = true
      redriveClearedPointer = false
    })
    .finally(() => {
      let released = false
      let rollbackPersisted = true
      if (finalizeReservation) {
        if (clearAndRedrive) {
          try {
            deps.getDb()?.markAsUndelivered(input.messages.map((message) => message.id))
          } catch {
            // Runtime teardown can close the DB while this delayed submit is settling.
            rollbackPersisted = false
          }
        }
        released =
          submitted || clearAndRedrive || releaseWithoutRedrive
            ? deps.state.clearWatermark(input.mailboxHandle, input.newestSequence, input.ptyId)
            : deps.state.deactivateWatermark(input.mailboxHandle, input.newestSequence, input.ptyId)
      }
      deps.settle(input.ptyId, input.flight)
      if (
        released &&
        rollbackPersisted &&
        !releaseWithoutRedrive &&
        (!clearAndRedrive || redriveClearedPointer)
      ) {
        deps.redrive(input.mailboxHandle, clearAndRedrive)
      }
    })
}
