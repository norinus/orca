import { afterEach, describe, expect, it, vi } from 'vitest'
import { RuntimeClientError, type RuntimeClient } from '../runtime-client'
import { TERMINAL_PROMPT_DELIVERY_RUNTIME_CAPABILITY } from '../../shared/protocol-version'
import { parseArgs } from '../args'
import { printHelp } from '../help'
import { COMMAND_SPECS } from '../specs'
import { TERMINAL_HANDLERS } from './terminal'

describe('terminal close CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the default close RPC unchanged', async () => {
    const call = vi.fn().mockResolvedValue({
      result: { close: { handle: 'term-1', tabId: 'tab-1', ptyKilled: true } }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await TERMINAL_HANDLERS['terminal close']({
      flags: new Map([['terminal', 'term-1']]),
      client: { call } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: true
    })

    expect(call).toHaveBeenCalledWith('terminal.close', { terminal: 'term-1' })
  })

  it('routes --tab to the durable whole-tab RPC', async () => {
    const parsed = parseArgs(['terminal', 'close', '--terminal', 'term-1', '--tab'])
    const call = vi.fn().mockResolvedValue({
      result: {
        close: {
          handle: 'term-1',
          tabId: 'tab-1',
          closeMode: 'tab',
          ptyKilled: false
        }
      }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await TERMINAL_HANDLERS['terminal close']({
      flags: parsed.flags,
      client: { call } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: true
    })

    expect(parsed.flags.get('tab')).toBe(true)
    expect(call).toHaveBeenCalledWith('terminal.closeTab', { terminal: 'term-1' })
  })

  it('documents that --tab waits for durable persistence', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    printHelp(COMMAND_SPECS, ['terminal', 'close'])

    const help = String(log.mock.calls[0]?.[0])
    expect(help).toContain('orca terminal close [--terminal <handle>] [--tab] [--json]')
    expect(help).toContain('durable persistence')
  })
})

describe('terminal send CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('marks combined text and Enter as an agent prompt candidate', async () => {
    const call = vi.fn().mockResolvedValue({
      result: { send: { handle: 'term-1', accepted: true, bytesWritten: 7 } }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await TERMINAL_HANDLERS['terminal send']({
      flags: new Map<string, string | true>([
        ['terminal', 'term-1'],
        ['text', 'review'],
        ['enter', true]
      ]),
      client: { call } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: true
    })

    expect(call).toHaveBeenCalledWith('terminal.send', {
      terminal: 'term-1',
      text: 'review',
      enter: true,
      interrupt: false,
      agentPrompt: true,
      client: { id: 'orca-cli', type: 'desktop' }
    })
  })

  it('keeps text-only and bare Enter sends as direct terminal input', async () => {
    const call = vi.fn().mockResolvedValue({
      result: { send: { handle: 'term-1', accepted: true, bytesWritten: 1 } }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await TERMINAL_HANDLERS['terminal send']({
      flags: new Map<string, string | true>([
        ['terminal', 'term-1'],
        ['text', 'x']
      ]),
      client: { call } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: true
    })
    await TERMINAL_HANDLERS['terminal send']({
      flags: new Map<string, string | true>([
        ['terminal', 'term-1'],
        ['enter', true]
      ]),
      client: { call } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: true
    })

    expect(call).toHaveBeenNthCalledWith(1, 'terminal.send', {
      terminal: 'term-1',
      text: 'x',
      enter: false,
      interrupt: false,
      client: { id: 'orca-cli', type: 'desktop' }
    })
    expect(call).toHaveBeenNthCalledWith(2, 'terminal.send', {
      terminal: 'term-1',
      text: undefined,
      enter: true,
      interrupt: false,
      client: { id: 'orca-cli', type: 'desktop' }
    })
  })

  it('passes retry identity and observation wait only for agent prompts', async () => {
    const call = vi.fn().mockResolvedValue({
      result: {
        send: {
          handle: 'term-1',
          accepted: true,
          bytesWritten: 8,
          prompt: {
            requestId: 'prompt-1',
            stages: ['input_accepted'],
            provider: 'codex',
            observation: 'supported',
            processIncarnation: 'inc-1',
            generation: 1,
            baselineWorkingSequence: 1
          }
        }
      }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await TERMINAL_HANDLERS['terminal send']({
      flags: new Map<string, string | true>([
        ['terminal', 'term-1'],
        ['text', 'continue'],
        ['enter', true],
        ['retry-request', 'prompt-1'],
        ['wait-submit', '3']
      ]),
      client: {
        call,
        getCliStatus: vi.fn().mockResolvedValue({
          result: {
            runtime: { capabilities: [TERMINAL_PROMPT_DELIVERY_RUNTIME_CAPABILITY] }
          }
        })
      } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: true
    })

    expect(call).toHaveBeenCalledWith(
      'terminal.send',
      expect.objectContaining({ agentPrompt: true, waitSubmitMs: 3_000 }),
      { orchestrationRequestId: 'prompt-1', timeoutMs: 13_000 }
    )
  })

  it('labels an old-host response as non-idempotent without claiming submission', async () => {
    const call = vi.fn().mockResolvedValue({
      result: { send: { handle: 'term-1', accepted: true, bytesWritten: 7 } }
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await TERMINAL_HANDLERS['terminal send']({
      flags: new Map<string, string | true>([
        ['terminal', 'term-1'],
        ['text', 'review'],
        ['enter', true]
      ]),
      client: { call } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: true
    })

    expect(call.mock.results[0]?.value).toBeDefined()
    const response = await call.mock.results[0]?.value
    expect(response.result.send.prompt).toEqual({
      requestId: 'unsupported-old-host',
      stages: ['input_accepted'],
      provider: 'old-host',
      observation: 'unsupported',
      processIncarnation: 'unknown',
      generation: 0,
      baselineWorkingSequence: 0
    })
  })

  it('does not fabricate an accepted prompt receipt for an old-host refusal', async () => {
    const call = vi.fn().mockResolvedValue({
      result: {
        send: {
          handle: 'term-1',
          accepted: false,
          bytesWritten: 0,
          refusedReason: 'permission'
        }
      }
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await TERMINAL_HANDLERS['terminal send']({
      flags: new Map<string, string | true>([
        ['terminal', 'term-1'],
        ['text', 'review'],
        ['enter', true]
      ]),
      client: { call } as unknown as RuntimeClient,
      cwd: '/tmp/worktree',
      json: false
    })

    const response = await call.mock.results[0]?.value
    expect(response.result.send.prompt).toBeUndefined()
    expect(String(log.mock.calls[0]?.[0])).toBe('Input refused by term-1: permission.')
  })

  it('refuses old-host retry before sending any input', async () => {
    const call = vi.fn()
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await expect(
      TERMINAL_HANDLERS['terminal send']({
        flags: new Map<string, string | true>([
          ['terminal', 'term-1'],
          ['text', 'review'],
          ['enter', true],
          ['retry-request', 'prompt-1']
        ]),
        client: {
          call,
          getCliStatus: vi.fn().mockResolvedValue({
            result: { runtime: { capabilities: [] } }
          })
        } as unknown as RuntimeClient,
        cwd: '/tmp/worktree',
        json: true
      })
    ).rejects.toMatchObject({ code: 'incompatible_runtime' })
    expect(call).not.toHaveBeenCalled()
  })

  it('preserves retry identity after a pre-write host failure', async () => {
    const call = vi
      .fn()
      .mockRejectedValueOnce(new RuntimeClientError('internal_error', 'terminal_not_writable'))
      .mockResolvedValueOnce({
        result: {
          send: {
            handle: 'term-1',
            accepted: true,
            bytesWritten: 13,
            prompt: {
              requestId: 'prompt-retry',
              stages: ['input_accepted'],
              provider: 'codex',
              observation: 'supported',
              processIncarnation: 'inc-1',
              generation: 1,
              baselineWorkingSequence: 0
            }
          }
        }
      })
    const client = {
      call,
      getCliStatus: vi.fn().mockResolvedValue({
        result: { runtime: { capabilities: [TERMINAL_PROMPT_DELIVERY_RUNTIME_CAPABILITY] } }
      })
    } as unknown as RuntimeClient
    const flags = new Map<string, string | true>([
      ['terminal', 'term-1'],
      ['text', 'retry safely'],
      ['enter', true],
      ['retry-request', 'prompt-retry']
    ])
    vi.spyOn(console, 'log').mockImplementation(() => {})

    await expect(
      TERMINAL_HANDLERS['terminal send']({ flags, client, cwd: '/tmp/worktree', json: true })
    ).rejects.toMatchObject({ message: 'terminal_not_writable' })
    await TERMINAL_HANDLERS['terminal send']({
      flags,
      client,
      cwd: '/tmp/worktree',
      json: true
    })

    expect(call).toHaveBeenCalledTimes(2)
    expect(call.mock.calls.map((args) => args[2])).toEqual([
      { orchestrationRequestId: 'prompt-retry' },
      { orchestrationRequestId: 'prompt-retry' }
    ])
  })
})
