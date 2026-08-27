import { describe, expect, it, vi } from 'vitest'
import { MAX_FILE_RANGE_READ_BYTES } from '../../../shared/file-range-read'
import type { IFilesystemProvider } from '../../providers/types'
import { readWorkerTranscript } from './worker-transcript-read'
import { MAX_REMOTE_TRANSCRIPT_SCAN_BYTES } from './worker-transcript-remote-read'

function codexMessage(id: string, text: string): Buffer {
  return Buffer.from(
    `${JSON.stringify({
      type: 'event_msg',
      payload: { id, type: 'agent_message', message: text }
    })}\n`
  )
}

function rangedProvider(readContents: () => Buffer): {
  provider: IFilesystemProvider
  readFile: ReturnType<typeof vi.fn>
  readFileRange: ReturnType<typeof vi.fn>
} {
  const readFile = vi.fn(async () => {
    throw new Error('Whole-file reads must not serve a ranged transcript')
  })
  const readFileRange = vi.fn(async (_path: string, position: number, length: number) => {
    const bytes = readContents().subarray(position, position + length)
    return { bytes, bytesRead: bytes.length }
  })
  return {
    provider: {
      readFile,
      readFileRange,
      supportsFileRangeRead: vi.fn(async () => true),
      stat: vi.fn(async () => ({
        size: readContents().length,
        type: 'file' as const,
        mtime: 0
      }))
    } as unknown as IFilesystemProvider,
    readFile,
    readFileRange
  }
}

describe('remote worker transcript reads', () => {
  it('returns and redacts the newest bounded page from an append-only transcript over 8 MiB', async () => {
    const capability = `dcap_${'A'.repeat(43)}`
    let contents = Buffer.concat([
      Buffer.alloc(MAX_REMOTE_TRANSCRIPT_SCAN_BYTES + 128, 0x78),
      Buffer.from('\n'),
      codexMessage('latest', `newest output ${capability}`)
    ])
    const { provider, readFile, readFileRange } = rangedProvider(() => contents)
    const transcriptPath = '/remote/home/ada/.codex/sessions/rollout.jsonl'

    const initial = await readWorkerTranscript({
      agent: 'codex',
      sessionId: 'remote-session',
      transcriptPath,
      filesystemProvider: provider,
      limit: 2
    })

    expect(initial).toMatchObject({
      ok: true,
      messages: [
        {
          id: 'latest',
          blocks: [{ type: 'text', text: 'newest output [dispatch capability redacted]' }]
        }
      ],
      nextOffset: contents.length,
      limited: true,
      warnings: expect.arrayContaining([
        'Dispatch capability tokens were redacted from transcript output.',
        'Transcript scanning stopped at the bounded byte limit; continue with the cursor.'
      ])
    })
    expect(readFile).not.toHaveBeenCalled()
    expect(readFileRange.mock.calls.every((call) => call[2] <= MAX_FILE_RANGE_READ_BYTES)).toBe(
      true
    )
    expect(readFileRange.mock.calls.reduce((sum, call) => sum + call[2], 0)).toBeLessThanOrEqual(
      MAX_REMOTE_TRANSCRIPT_SCAN_BYTES + 1
    )
    expect(JSON.stringify(initial)).not.toContain(capability)
    if (!initial.ok) {
      throw new Error('Expected an initial transcript page')
    }

    contents = Buffer.concat([contents, codexMessage('appended', 'arrived after the first read')])
    await expect(
      readWorkerTranscript({
        agent: 'codex',
        sessionId: 'remote-session',
        transcriptPath,
        filesystemProvider: provider,
        offset: initial.nextOffset,
        limit: 2
      })
    ).resolves.toMatchObject({
      ok: true,
      messages: [
        { id: 'appended', blocks: [{ type: 'text', text: 'arrived after the first read' }] }
      ],
      nextOffset: contents.length,
      limited: false
    })
  })

  it('keeps the bounded whole-file fallback for an older SSH host', async () => {
    const contents = codexMessage('legacy', 'small legacy transcript')
    const readFile = vi.fn(async () => ({ content: contents.toString('utf8'), isBinary: false }))
    const readFileRange = vi.fn()
    const provider = {
      readFile,
      readFileRange,
      supportsFileRangeRead: vi.fn(async () => false)
    } as unknown as IFilesystemProvider

    await expect(
      readWorkerTranscript({
        agent: 'codex',
        sessionId: 'legacy-session',
        transcriptPath: '/remote/legacy.jsonl',
        filesystemProvider: provider
      })
    ).resolves.toMatchObject({
      ok: true,
      messages: [{ id: 'legacy', blocks: [{ type: 'text', text: 'small legacy transcript' }] }]
    })
    expect(readFile).toHaveBeenCalledWith('/remote/legacy.jsonl', {
      maxTextBytes: MAX_REMOTE_TRANSCRIPT_SCAN_BYTES
    })
    expect(readFileRange).not.toHaveBeenCalled()
  })
})
