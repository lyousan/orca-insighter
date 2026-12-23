/**
 * Byte-exact streaming JSONL reader for incremental `mtime + byteOffset` indexing.
 * Splits strictly on 0x0A ('\n') in Buffer space so multibyte UTF-8 characters and
 * partially written trailing lines are never corrupted or skipped.
 */
import fs from 'node:fs'

export interface JsonlReadResult {
  nextOffset: number
  linesRead: number
  parseErrors: number
}

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value) {
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
      ? value.replace(' ', 'T') + 'Z'
      : value
    const ms = Date.parse(normalized)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

export async function streamCompleteJsonlLines(
  filePath: string,
  startOffset: number,
  onRecord: (record: Record<string, unknown>) => void,
  options?: { skipLine?: (lineBuf: Buffer) => boolean }
): Promise<JsonlReadResult> {
  const safeStart = Math.max(0, startOffset)
  let nextOffset = safeStart
  let linesRead = 0
  let parseErrors = 0
  let carry: Buffer = Buffer.alloc(0)
  const skipLine = options?.skipLine

  const stream = fs.createReadStream(filePath, {
    start: safeStart,
    highWaterMark: 64 * 1024,
  })

  try {
    for await (const chunk of stream) {
      const buf = chunk as Buffer
      let searchFrom = 0
      while (true) {
        const nlIdx = buf.indexOf(0x0a, searchFrom)
        if (nlIdx === -1) break
        const piece = buf.subarray(searchFrom, nlIdx)
        const lineBuf = carry.length > 0 ? Buffer.concat([carry, piece]) : piece
        nextOffset += lineBuf.length + 1
        carry = Buffer.alloc(0)
        searchFrom = nlIdx + 1

        if (skipLine && skipLine(lineBuf)) {
          linesRead++
          continue
        }

        let lineStr = lineBuf.toString('utf8')
        if (lineStr.endsWith('\r')) lineStr = lineStr.slice(0, -1)
        const trimmed = lineStr.trim()
        if (!trimmed) continue
        linesRead++
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          parseErrors++
          continue
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          onRecord(parsed as Record<string, unknown>)
        }
      }
      if (searchFrom < buf.length) {
        const tail = buf.subarray(searchFrom)
        carry = carry.length > 0 ? Buffer.concat([carry, tail]) : Buffer.from(tail)
      }
    }
  } finally {
    stream.destroy()
  }

  return { nextOffset, linesRead, parseErrors }
}
