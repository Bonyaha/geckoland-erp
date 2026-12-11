import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Resolve the logs directory relative to this file.
// This works independently of the directory from which Node.js is started.
const currentDirectory = path.dirname(fileURLToPath(import.meta.url))
const logsDirectory = path.resolve(currentDirectory, '../../logs')

const auditLogPath = path.join(logsDirectory, 'stock-sync-audit.jsonl')

// Serialize writes so concurrent calls within this Node.js process
// are handled one at a time.
let writeQueue: Promise<void> = Promise.resolve()

/**
 * Appends one structured audit record to the JSONL log.
 *
 * Each call writes exactly one JSON object followed by a newline.
 * Errors are propagated to the caller.
 */
export function appendStockSyncAuditLog(
  record: Record<string, unknown>,
): Promise<void> {
  const writeOperation = writeQueue.then(async () => {
    // Create the logs directory if it doesn't exist.
    await mkdir(logsDirectory, { recursive: true })

    // Append one JSON record per line.
    const logEntry = `${JSON.stringify(record)}\n`

    await appendFile(auditLogPath, logEntry, {
      encoding: 'utf8',
    })
  })

  // Keep the queue usable if one write fails.
  // The original writeOperation still rejects, so the caller
  // can handle the error.
  writeQueue = writeOperation.catch(() => undefined)

  return writeOperation
}