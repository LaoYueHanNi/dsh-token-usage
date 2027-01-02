/**
 * HTTP preview route of the token-usage plugin: an admission-guarded exact
 * `GET /token-usage/image-preview` serving one recorded compression side
 * (`kind=original|compressed`) as raw image bytes for the comparison dialog.
 *
 * Access is bounded by the durable ledger: a request is served only when the
 * `(sessionId, variantId)` pair matches a recorded compression row, so the
 * route can never be used as a generic attachment reader or path oracle.
 *
 * @module token-usage/image-compression-preview-route
 */

import { Buffer } from 'node:buffer'
import type { IncomingMessage } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { ImageCompressionLogRecord } from './context-health/image-compression-log.ts'
import {
  readImageCompressionPreview,
  type ImageCompressionPreviewKind,
  type PreviewAttachmentStoreLike,
} from './context-health/image-compression-preview.ts'
import { consoleLogger, type LoggerLike } from './log.ts'
import type { RouteAdmission } from './route-admission.ts'
import { REFUSAL_HEADERS, refusalText, routeRejection } from './stats-route.ts'
import { IMAGE_PREVIEW_PATH } from './wire.ts'

export { IMAGE_PREVIEW_PATH } from './wire.ts'

/** Options for {@link createImageCompressionPreviewRoute}. */
export interface ImageCompressionPreviewRouteOptions {
  /** Host admission check; omitted leaves the same-origin guard alone. */
  admission?: RouteAdmission
  /** Reads the data directory currently in force (it may relocate live). */
  dataDir: () => string
  /** Looks up the host attachment store per request; omitted degrades to the plugin cache only. */
  attachments?: () => PreviewAttachmentStoreLike | undefined
  /** Reads the compression ledger rows for the requested session. */
  records: (sessionIds: readonly string[]) => Promise<readonly ImageCompressionLogRecord[]>
  /** Diagnostic sink; defaults to console. */
  logger?: LoggerLike
}

interface PreviewQuery {
  readonly sessionId: string
  readonly variantId: string
  readonly kind: ImageCompressionPreviewKind
}

const MAX_PARAM_LENGTH = 256

function parsePreviewQuery(req: IncomingMessage): PreviewQuery | undefined {
  let params: URLSearchParams
  try {
    params = new URL(req.url ?? '/', 'http://localhost').searchParams
  } catch {
    return undefined
  }
  const sessionId = params.get('sessionId') ?? ''
  const variantId = params.get('variantId') ?? ''
  const kind = params.get('kind')
  if (sessionId === '' || sessionId.length > MAX_PARAM_LENGTH) return undefined
  if (variantId === '' || variantId.length > MAX_PARAM_LENGTH) return undefined
  if (kind !== 'original' && kind !== 'compressed') return undefined
  return { sessionId, variantId, kind }
}

function writeText(res: Parameters<WebRoute['handler']>[1], status: number, text: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(text)
}

/**
 * Build the preview route over a data directory and ledger reader that may
 * change live.
 * @param options - admission, data directory, attachment lookup, and ledger reader.
 * @returns the exact GET route serving raw preview image bytes.
 */
export function createImageCompressionPreviewRoute(
  options: ImageCompressionPreviewRouteOptions,
): WebRoute {
  const logger = options.logger ?? consoleLogger
  return {
    kind: 'exact',
    path: IMAGE_PREVIEW_PATH,
    handler: async (req, res, peer?: unknown) => {
      const rejection = routeRejection(req, options.admission, peer)
      if (rejection !== undefined) {
        res.writeHead(rejection, REFUSAL_HEADERS)
        res.end(refusalText(rejection))
        return
      }
      if (req.method !== 'GET') {
        writeText(res, 405, 'method not allowed', { allow: 'GET' })
        return
      }
      const query = parsePreviewQuery(req)
      if (query === undefined) {
        writeText(res, 400, 'invalid preview query')
        return
      }
      let records: readonly ImageCompressionLogRecord[]
      try {
        records = await options.records([query.sessionId])
      } catch (err) {
        logger.warn('[token-usage] failed to read image compression ledger for preview:', err)
        writeText(res, 500, 'preview ledger unavailable')
        return
      }
      let record: ImageCompressionLogRecord | undefined
      for (let i = records.length - 1; i >= 0; i -= 1) {
        if (records[i]?.variantId === query.variantId) {
          record = records[i]
          break
        }
      }
      if (record === undefined) {
        writeText(res, 404, 'preview not found')
        return
      }
      let preview
      try {
        preview = await readImageCompressionPreview(record, query.kind, {
          dataDir: options.dataDir,
          ...(options.attachments !== undefined ? { attachments: options.attachments } : {}),
        })
      } catch (err) {
        logger.warn('[token-usage] failed to read image compression preview:', err)
        writeText(res, 500, 'preview unavailable')
        return
      }
      if (preview === undefined) {
        writeText(res, 404, 'preview not found')
        return
      }
      res.writeHead(200, {
        'content-type': preview.mediaType,
        'content-length': String(preview.data.byteLength),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-disposition': 'inline',
      })
      res.end(Buffer.from(preview.data.buffer, preview.data.byteOffset, preview.data.byteLength))
    },
  }
}
