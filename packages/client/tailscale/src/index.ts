/** Private mobile access with persistent device grants and explicit local-owner management. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { PeerScope } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { TailscaleLink, authorizeStableLink } from './link-access.ts'
import { createNativeDriver } from './native.ts'
import { TailscaleController } from './controller.ts'
import { TailscaleError } from './protocol.ts'
import type { TailscaleConfig, TailscaleStatus } from './types.ts'

/** Stable Loader plugin name. */
export const name = 'tailscale'
/** Credentials own device grants and the remembered local-owner connection choice. */
export const inject = ['webServer', 'connection', 'credentials']
/** Local CLI and listener deployment choices. */
export interface Config extends TailscaleConfig {}
const milliseconds = (): z<number> => z.number().step(1).min(1).max(600_000)
/** Validated private-access settings. */
export const Config: z<Config> = z.object({
  executable: z.string().default('tailscale'),
  httpsPort: z.number().step(1).min(1).max(65535).default(8443),
  commandTimeoutMs: milliseconds().default(15000),
  shutdownGraceMs: milliseconds().default(3000),
  readinessPollMs: milliseconds().default(250),
})

function send(res: ServerResponse, status: number, body: TailscaleStatus): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}
function isLocalHost(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (host === undefined || req.headers.forwarded !== undefined || req.headers['x-forwarded-host'] !== undefined) return false
  try {
    const url = new URL(`http://${host}`)
    return ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
      && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
  } catch (_error) { return false }
}
async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return undefined
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    if (size > 1024) { req.resume(); return undefined }
    chunks.push(chunk)
  }
  let value: unknown
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch (_error) { return undefined }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Install private pairing and local management; restore only a previously saved user choice.
 * @param ctx Owning plugin context.
 * @param config Validated CLI and deadline settings.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const link = await TailscaleLink.create(ctx.credentials, ctx.get('profileContext')?.name ?? 'unprofiled')
  if (typeof ctx.connection.restoreBrowser !== 'function') throw new TailscaleError('upgrade-required')
  const peers = new Map<string, PeerScope>()
  // Live user intent can fail closed even when a disk error prevents saving a stop request.
  let requested = link.enabled
  let intentRevision = 0
  const controller = new TailscaleController(config, createNativeDriver(config), {
    registerTrustedOrigin: origin => ctx.connection.registerTrustedOrigin(origin, {
      restore: async (request, legacy) => {
        if (!requested) return undefined
        const agent = request.headers instanceof Headers ? request.headers.get('user-agent') : request.headers['user-agent']
        const cookie = await link.migrate(origin, legacy, typeof agent === 'string' ? agent : '')
        return requested ? cookie : undefined
      },
      authenticate: (request) => {
        if (!requested) return undefined
        const device = link.authenticate(origin, request)
        if (device === undefined) return undefined
        let peer = peers.get(device.id)
        if (peer === undefined || peer.signal.aborted) {
          peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
          peers.set(device.id, peer)
        }
        return { peer, cookie: device.cookie }
      },
    }),
    authenticatedUrl: origin => link.url(origin),
  }, ctx.webServer.getOrigin())
  const snapshot = (status: TailscaleStatus): TailscaleStatus => ({ ...status, autoStart: link.enabled, devices: link.devices() })
  // Managed origins own their credentials: the shared launch-token and API logins stay closed there,
  // and an already signed-in browser is migrated onto this origin's own device cookie before admission.
  ctx.on('webserver/request', async (req, res, next) => {
    const origin = requested ? controller.activeOrigin() : undefined
    if (origin === undefined) { await next(); return }
    let matches = false
    try { matches = new URL(`https://${req.headers.host ?? ''}`).origin === origin } catch (_error) { matches = false }
    if (!matches) { await next(); return }
    const url = new URL(req.url ?? '/', 'https://dsh.invalid')
    if (url.pathname === '/connect') {
      res.writeHead(403, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
      res.end('device pairing required; scan a new QR code on this PC.\n')
      return
    }
    /** Document loads are the only responses a browser login may be migrated or refreshed on. */
    const page = url.pathname === '/' || url.pathname.endsWith('/index.html')
    if (req.method === 'GET' && page) {
      const restored = await ctx.connection.restoreBrowser?.(req)
      if (restored !== undefined) {
        const headers = Object.fromEntries(restored.headers)
        if (restored.status === 303) headers.location = '/'
        res.writeHead(restored.status, headers)
        res.end()
        return
      }
      const device = link.authenticate(origin, req)
      if (device !== undefined) {
        res.setHeader('set-cookie', device.cookie)
        res.setHeader('cache-control', 'no-store')
        res.setHeader('referrer-policy', 'no-referrer')
      }
    }
    await next()
  })
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/tailscale/connect', auth: 'anonymous',
    handler: async (req, res) => {
      const restored = requested ? await ctx.connection.restoreBrowser?.(req) : undefined
      if (restored !== undefined) {
        const headers = Object.fromEntries(restored.headers)
        if (restored.status === 303) headers.location = '/'
        res.writeHead(restored.status, headers)
        res.end()
        return
      }
      await authorizeStableLink(req, res, requested ? controller.activeOrigin() : undefined, link,
        () => requested ? controller.activeOrigin() : undefined)
    },
  }), 'tailscale: device pairing entry')

  const operate = async (action: string, body: Record<string, unknown>): Promise<TailscaleStatus> => {
    if (action === 'start') {
      const revision = ++intentRevision
      await link.setEnabled(true)
      // A newer stop must win even if this older enable was still saving to disk.
      if (revision !== intentRevision) return controller.status()
      requested = true
      return controller.start()
    }
    if (action === 'stop') {
      intentRevision++
      requested = false
      try { await link.setEnabled(false) }
      catch (error) { await controller.stop(); throw error }
      return controller.stop()
    }
    if (action === 'rotate') await link.rotate()
    if (action === 'revoke' && typeof body.id === 'string') {
      await link.revoke(body.id)
      const peer = peers.get(body.id)
      peers.delete(body.id)
      await peer?.dispose()
    }
    return controller.status()
  }
  for (const action of ['status', 'start', 'stop', 'rotate', 'revoke'] as const) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: `/tailscale/${action}`, auth: 'anonymous',
      handler: async (req, res) => {
        if (!isLocalHost(req)) { send(res, 403, { state: 'error', code: 'forbidden' }); return }
        const admission = ctx.connection.admit(req)
        if ('rejection' in admission) {
          send(res, admission.rejection, { state: 'error', code: admission.rejection === 401 ? 'unauthorized' : 'forbidden' })
          return
        }
        // Other plugins may augment principal kinds; only the owner may manage credentials.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- other plugins extend the principal kind map.
        if (admission.peer.principal.kind !== 'owner') { send(res, 403, { state: 'error', code: 'forbidden' }); return }
        const method = action === 'status' ? 'GET' : 'POST'
        if (req.method !== method) { res.setHeader('allow', method); send(res, 405, { state: 'error', code: 'request-invalid' }); return }
        const body = action === 'status' ? {} : await jsonBody(req)
        const valid = body !== undefined && (action === 'revoke'
          ? Object.keys(body).length === 1 && typeof body.id === 'string' && /^[a-f0-9]{32}$/u.test(body.id)
          : Object.keys(body).length === 0)
        if (!valid || body === undefined) { send(res, 400, { state: 'error', code: 'request-invalid' }); return }
        let result: TailscaleStatus
        try { result = await operate(action, body) }
        catch (error) { result = { state: 'error', code: error instanceof TailscaleError ? error.code : 'link-storage-error' } }
        send(res, result.state === 'error' ? 409 : 200, snapshot(result))
      },
    }), `tailscale: ${action} route`)
  }

  ctx.effect(() => {
    const lifetime = new AbortController()
    const task = (async () => {
      while (!lifetime.signal.aborted) {
        if (requested && controller.activeOrigin() === undefined) {
          try { await controller.start() }
          catch (_error) { /* Native shutdown failures do not discard the user's saved choice. */ }
        }
        try { await delay(5000, undefined, { signal: lifetime.signal, ref: false }) }
        catch (error) { if (!lifetime.signal.aborted) throw error }
      }
    })()
    return async () => {
      lifetime.abort()
      await controller.dispose()
      await task
      await Promise.all([...peers.values()].map(peer => peer.dispose()))
      peers.clear()
    }
  }, 'tailscale: remembered connection lifetime')
}
