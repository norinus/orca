type WorkerListCursorV1 = {
  version: 1
  snapshot: { createdAt: string; dispatchId: string }
  after: { createdAt: string; dispatchId: string }
}

type WorkerListCursorV2 = {
  version: 2
  snapshot: { databaseId: number }
  after: { createdAt: string; dispatchId: string }
}

type WorkerListCursor = WorkerListCursorV1 | WorkerListCursorV2

export function encodeWorkerListCursor(cursor: WorkerListCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

export function decodeWorkerListCursor(value: string): WorkerListCursor | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8')
    ) as Partial<WorkerListCursor>
    if (!parsed.snapshot || !parsed.after) {
      return null
    }
    if (
      parsed.version === 1 &&
      typeof (parsed.snapshot as Partial<WorkerListCursorV1['snapshot']>).createdAt === 'string' &&
      typeof (parsed.snapshot as Partial<WorkerListCursorV1['snapshot']>).dispatchId === 'string' &&
      typeof parsed.after.createdAt === 'string' &&
      typeof parsed.after.dispatchId === 'string'
    ) {
      return parsed as WorkerListCursorV1
    }
    const databaseId = (parsed.snapshot as Partial<WorkerListCursorV2['snapshot']>).databaseId
    if (
      parsed.version === 2 &&
      Number.isSafeInteger(databaseId) &&
      Number(databaseId) > 0 &&
      typeof parsed.after.createdAt === 'string' &&
      typeof parsed.after.dispatchId === 'string'
    ) {
      return parsed as WorkerListCursorV2
    }
    return null
  } catch {
    return null
  }
}

export type { WorkerListCursor }
