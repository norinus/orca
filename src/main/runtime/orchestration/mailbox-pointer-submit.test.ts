import { describe, expect, it, vi } from 'vitest'
import { OrchestrationMailboxPointerState } from './mailbox-pointer-state'
import { submitOrchestrationMailboxPointer } from './mailbox-pointer-submit'

describe('orchestration mailbox pointer submit', () => {
  it('submits a staged pointer while its live PTY is cold parked', async () => {
    const ptyId = 'pty-parked'
    const mailboxHandle = 'run:run-1'
    const leaf = {
      tabId: 'tab-1',
      leafId: 'leaf-1',
      ptyId,
      writable: true,
      lastAgentStatus: 'idle' as const,
      lastAgentStatusObservedLive: true,
      lastOscTitle: 'Codex done'
    }
    const state = new OrchestrationMailboxPointerState()
    const flight = state.beginFlight(ptyId)
    state.setWatermark(mailboxHandle, 1, ptyId, 'tab-1:leaf-1')
    const writePty = vi.fn(async () => true)
    const resolveMailbox = vi.fn(() => mailboxHandle)
    const settle = vi.fn(() => {
      state.settleFlight(ptyId, flight)
    })
    const target = {
      leaf,
      terminalHandle: 'term-parked',
      processIncarnation: 'inc-parked'
    }

    submitOrchestrationMailboxPointer(
      {
        mailboxOwner: { resolve: resolveMailbox } as never,
        state,
        getDb: () => ({ areUnreadMessages: () => true }) as never,
        resolveSubmitTarget: () => target,
        getMessageWaiters: () => undefined,
        isLeafPtyProvenAbsent: async () => false,
        writePty,
        settle,
        redrive: vi.fn()
      },
      {
        leaf,
        mailboxHandle,
        messages: [{ id: 'msg-1', type: 'status' }],
        newestSequence: 1,
        ptyId,
        flight,
        expectedTarget: target
      }
    )

    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce())
    expect(writePty).toHaveBeenCalledOnce()
    expect(writePty).toHaveBeenCalledWith(ptyId, '\r')
    expect(resolveMailbox).toHaveBeenCalledWith(leaf, undefined, {
      terminalHandle: 'term-parked'
    })
  })

  it.each([
    ['working', { lastAgentStatus: 'working' as const }],
    ['permission', { lastAgentStatus: 'permission' as const }],
    ['stale', null]
  ])('does not submit after the parked target becomes %s', async (_name, targetOverride) => {
    const ptyId = 'pty-parked'
    const mailboxHandle = 'run:run-1'
    const leaf = {
      tabId: 'tab-1',
      leafId: 'leaf-1',
      ptyId,
      writable: true,
      lastAgentStatus: 'idle' as const,
      lastAgentStatusObservedLive: true,
      lastOscTitle: 'Codex done'
    }
    const expectedTarget = {
      leaf,
      terminalHandle: 'term-parked',
      processIncarnation: 'inc-parked'
    }
    const currentTarget = targetOverride
      ? { ...expectedTarget, leaf: { ...leaf, ...targetOverride } }
      : null
    const state = new OrchestrationMailboxPointerState()
    const flight = state.beginFlight(ptyId)
    state.setWatermark(mailboxHandle, 1, ptyId, 'tab-1:leaf-1')
    const markAsUndelivered = vi.fn()
    const writePty = vi.fn(async () => true)
    const settle = vi.fn(() => state.settleFlight(ptyId, flight))
    const redrive = vi.fn()

    submitOrchestrationMailboxPointer(
      {
        mailboxOwner: { resolve: () => mailboxHandle } as never,
        state,
        getDb: () => ({ areUnreadMessages: () => true, markAsUndelivered }) as never,
        resolveSubmitTarget: () => currentTarget,
        getMessageWaiters: () => undefined,
        isLeafPtyProvenAbsent: async () => false,
        writePty,
        settle,
        redrive
      },
      {
        leaf,
        mailboxHandle,
        messages: [{ id: 'msg-1', type: 'status' }],
        newestSequence: 1,
        ptyId,
        flight,
        expectedTarget
      }
    )

    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce())
    expect(writePty).not.toHaveBeenCalled()
    expect(markAsUndelivered).toHaveBeenCalledWith(['msg-1'])
    expect(redrive).toHaveBeenCalledWith(mailboxHandle, true)
  })

  it('does not submit after the parked PTY incarnation is replaced', async () => {
    const ptyId = 'pty-parked'
    const mailboxHandle = 'run:run-1'
    const leaf = {
      tabId: 'tab-1',
      leafId: 'leaf-1',
      ptyId,
      writable: true,
      lastAgentStatus: 'idle' as const,
      lastAgentStatusObservedLive: true,
      lastOscTitle: 'Codex done'
    }
    const expectedTarget = {
      leaf,
      terminalHandle: 'term-parked',
      processIncarnation: 'inc-original'
    }
    const state = new OrchestrationMailboxPointerState()
    const flight = state.beginFlight(ptyId)
    state.setWatermark(mailboxHandle, 1, ptyId, 'tab-1:leaf-1')
    const markAsUndelivered = vi.fn()
    const writePty = vi.fn(async () => true)
    const settle = vi.fn(() => state.settleFlight(ptyId, flight))

    submitOrchestrationMailboxPointer(
      {
        mailboxOwner: { resolve: () => mailboxHandle } as never,
        state,
        getDb: () => ({ areUnreadMessages: () => true, markAsUndelivered }) as never,
        resolveSubmitTarget: () => ({ ...expectedTarget, processIncarnation: 'inc-replaced' }),
        getMessageWaiters: () => undefined,
        isLeafPtyProvenAbsent: async () => false,
        writePty,
        settle,
        redrive: vi.fn()
      },
      {
        leaf,
        mailboxHandle,
        messages: [{ id: 'msg-1', type: 'status' }],
        newestSequence: 1,
        ptyId,
        flight,
        expectedTarget
      }
    )

    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce())
    expect(writePty).not.toHaveBeenCalled()
    expect(markAsUndelivered).toHaveBeenCalledWith(['msg-1'])
  })

  it('settles without redriving when teardown closes the database before rollback', async () => {
    const ptyId = 'pty-teardown'
    const mailboxHandle = 'run:run-teardown'
    const leaf = {
      tabId: 'tab-teardown',
      leafId: 'leaf-teardown',
      ptyId,
      writable: true,
      lastAgentStatus: 'idle' as const,
      lastAgentStatusObservedLive: true,
      lastOscTitle: 'Codex done'
    }
    const expectedTarget = {
      leaf,
      terminalHandle: 'term-teardown',
      processIncarnation: 'inc-teardown'
    }
    const state = new OrchestrationMailboxPointerState()
    const flight = state.beginFlight(ptyId)
    state.setWatermark(mailboxHandle, 1, ptyId, 'tab-teardown:leaf-teardown')
    const settle = vi.fn(() => state.settleFlight(ptyId, flight))
    const redrive = vi.fn()

    submitOrchestrationMailboxPointer(
      {
        mailboxOwner: { resolve: () => mailboxHandle } as never,
        state,
        getDb: () =>
          ({
            areUnreadMessages: () => true,
            markAsUndelivered: () => {
              throw new Error('database is not open')
            }
          }) as never,
        resolveSubmitTarget: () => null,
        getMessageWaiters: () => undefined,
        isLeafPtyProvenAbsent: async () => false,
        writePty: vi.fn(async () => true),
        settle,
        redrive
      },
      {
        leaf,
        mailboxHandle,
        messages: [{ id: 'msg-teardown', type: 'status' }],
        newestSequence: 1,
        ptyId,
        flight,
        expectedTarget
      }
    )

    await vi.waitFor(() => expect(settle).toHaveBeenCalledOnce())
    expect(redrive).not.toHaveBeenCalled()
  })
})
