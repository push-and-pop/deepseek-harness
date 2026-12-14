/** Host registry and HTTP adapter for generic Connection RPC channels. */

import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { PeerId, PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionInteractions } from './connect-protocol.ts'
import {
  RpcId,
  type ClientRequest,
  type RpcId as RpcIdType,
} from './rpc.ts'
import { clientRequestSchema } from './rpc-schema.ts'
import { bridge } from './http-bridge.ts'
import { isRemoteAuthority, isTrustedApiRequest } from './api-request-trust.ts'
import { API_PATH } from './api-path.ts'
import type { BrowserAuth } from './browser-auth.ts'
import { Peer } from './peer.ts'
import type {
  PeerAdmission,
  ConnectionAdmission,
  ConnectionIndexRequest,
  ConnectionIndexResponse,
  ConnectionFetchRoute,
  ConnectionFetchHandler,
  HostConnectionFetch,
  ConnectionRpcEndpointMatcher,
  ConnectionRpcFailure,
  ConnectionRpcHandler,
  ConnectionRpcResult,
  ConnectionRequestRejection,
  ConnectionTrustRequest,
  HostConnectionHandle,
  TrustedOriginOptions,
  HostConnectionRpc,
} from './rpc.ts'

const INVALID_REQUEST_RPC_ID = RpcId('invalid-request')
const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

interface PeerRecord {
  readonly peer: Peer
  readonly origin?: string
  ownsSocket: boolean
}

interface TrustedOrigin {
  readonly url: URL
  readonly registrations: Set<symbol>
  readonly browserPeer: Peer
  readonly authenticate: TrustedOriginOptions['authenticate']
  readonly restore: TrustedOriginOptions['restore']
  readonly authenticatedPeers: Set<PeerScope>
}

interface ConnectionRpcInterceptor {
  readonly matches: ConnectionRpcEndpointMatcher
  readonly fetchHandler: ConnectionFetchHandler
}

interface RegisteredFetchRoute {
  readonly methods: ReadonlySet<string>
  readonly requestBody: ConnectionFetchRoute['requestBody']
  readonly fetch: ConnectionFetchRoute['fetch']
}

interface ConnectionServerResponse {
  readonly type: 'server-response'
  readonly rpcId: RpcIdType
  readonly result: ConnectionRpcResult<unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Connection transport and RPC registrations. */
    connection: HostConnectionHandle
  }
}

/** Host Connection service whose channel registrations belong to the caller fiber. */
export class HostConnectionService extends Service implements HostConnectionHandle {
  /** The owner Peer shared by browser connections outside dynamically registered origins. */
  readonly browserPeer: PeerScope
  private readonly peers = new Map<PeerId, PeerRecord>()
  private readonly owner: Context
  private disposed = false
  private readonly interceptors = new Map<string, ConnectionRpcInterceptor>()
  private readonly fetchRoutes = new Map<string, RegisteredFetchRoute>()

  private readonly trustedOrigins = new Map<string, TrustedOrigin>()

  /** Whether configuration or a live HTTPS proxy registration grants a remote authority. */
  get allowsRemoteAuthorities(): boolean {
    return this.trustedHosts.some(isRemoteAuthority)
      || [...this.trustedOrigins.values()].some(registration => isRemoteAuthority(registration.url.host))
  }

  /** Register one exact HTTPS proxy origin in the calling Context.
   * @param origin Canonical trusted HTTPS origin.
   * @param options Optional browser credential owner and verified legacy migration.
   * @returns Scoped disposer revoking admission and disposing origin Peers.
   */
  registerTrustedOrigin(origin: string, options?: TrustedOriginOptions): () => Promise<void> {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || (origin !== url.origin && origin !== `${url.origin}/`)
      || url.hostname.includes('*')) {
      throw new Error('connection: trusted origin must be a canonical HTTPS origin without credentials, path, query, or fragment')
    }
    const key = url.origin
    const token = Symbol(key)
    return this.ctx.effect(() => {
      if (this.disposed) throw new Error('connection: cannot register a trusted origin after disposal')
      const existing = this.trustedOrigins.get(key)
      if (existing !== undefined && (existing.authenticate !== options?.authenticate || existing.restore !== options?.restore)) {
        throw new Error('connection: a trusted origin cannot mix different browser authentication owners')
      }
      const registration = existing ?? {
        url,
        registrations: new Set<symbol>(),
        browserPeer: new Peer(this.owner, { principal: { kind: 'owner' } }),
        authenticate: options?.authenticate,
        restore: options?.restore,
        authenticatedPeers: new Set<PeerScope>(),
      }
      registration.registrations.add(token)
      this.trustedOrigins.set(key, registration)
      return async () => {
        registration.registrations.delete(token)
        if (registration.registrations.size !== 0) return
        this.trustedOrigins.delete(key)
        const peers: PeerScope[] = [registration.browserPeer, ...registration.authenticatedPeers]
        for (const [id, record] of this.peers) {
          if (record.origin !== key) continue
          this.peers.delete(id)
          peers.push(record.peer)
        }
        await Promise.all(peers.map(peer => peer.dispose()))
      }
    }, `client-connection: trusted origin ${key}`)
  }

  /**
   * Provide the Host half over the active HTTP server.
   * @param ctx - owning Connection plugin context.
   * @param trustedHosts - deployment authorities accepted by the Host/Origin fence.
   * @param browserAuth - process token and persistent browser-session owner.
   */
  constructor(
    ctx: Context,
    private readonly trustedHosts: readonly string[],
    private readonly browserAuth: BrowserAuth,
  ) {
    super(ctx, 'connection')
    this.owner = ctx
    this.browserPeer = new Peer(ctx, { principal: { kind: 'owner' } })
    ctx.effect(() => async () => {
      this.disposed = true
      const peers = [this.browserPeer, ...Array.from(this.peers.values(), record => record.peer),
        ...Array.from(this.trustedOrigins.values()).flatMap(registration => [registration.browserPeer, ...registration.authenticatedPeers])]
      this.peers.clear()
      this.trustedOrigins.clear()
      await Promise.all(peers.map(peer => peer.dispose()))
    }, 'client-connection: Peer scopes')
  }

  /** Generic channel registry scoped to the Context reading this service. */
  get rpc(): HostConnectionRpc {
    const owner = this.ctx
    return {
      handle: (channel, handler) => this.register(owner, channel, handler),
      intercept: (channel, matches, handler) =>
        this.registerInterceptor(owner, channel, matches, handler),
    }
  }

  /** Exact Fetch-route registry scoped to the Context reading this service. */
  get fetch(): HostConnectionFetch {
    const owner = this.ctx
    return {
      register: route => this.registerFetchRoute(owner, route),
    }
  }

  /** Apply the Host/Origin fence and require an authenticated live Peer. */
  requestRejection(request: ConnectionTrustRequest): ConnectionRequestRejection {
    const admission = this.admit(request)
    return 'rejection' in admission ? admission.rejection : undefined
  }

  /** Browser requests share an owner Peer; API HTTP does not depend on an attached socket. */
  admit(request: ConnectionTrustRequest): PeerAdmission {
    if (!this.isTrusted(request)) return { rejection: 403 }
    if (this.disposed) return { rejection: 401 }
    const registration = this.registeredOrigin(request)
    if (registration?.authenticate !== undefined) {
      const accepted = this.authenticateRegistered(request, registration)
      return accepted === undefined ? { rejection: 401 } : { peer: accepted.peer }
    }
    const secure = this.isSecure(request)
    if (this.browserAuth.isAuthenticated(request, secure)) {
      const registration = this.registeredOrigin(request)
      return { peer: registration?.browserPeer ?? this.browserPeer }
    }
    const id = this.browserAuth.authenticateApi(request, secure)
    const record = id === undefined ? undefined : this.peers.get(id)
    return record === undefined ? { rejection: 401 } : { peer: record.peer }
  }

  /** Create one in-process Peer owned by the Context that read this service. */
  createPeer(options: { readonly principal: Principal; readonly interactions?: ConnectionInteractions }): PeerScope {
    return new Peer(this.ctx, options)
  }

  /** Claim API socket ownership synchronously; callers release on termination or failed upgrade. */
  admitConnection(request: ConnectionTrustRequest): ConnectionAdmission {
    const admission = this.admit(request)
    if ('rejection' in admission) return admission
    const record = this.peers.get(admission.peer.id)
    if (record === undefined) return { ...admission, release: () => Promise.resolve() }
    if (record.ownsSocket) return { rejection: 409 }
    record.ownsSocket = true
    let released: Promise<void> | undefined
    return {
      peer: record.peer,
      release: () => {
        if (released !== undefined) return released
        this.peers.delete(record.peer.id)
        released = record.peer.dispose()
        return released
      },
    }
  }

  private authenticateRegistered(request: ConnectionTrustRequest, registration: TrustedOrigin) {
    const accepted = registration.authenticate?.(request)
    if (accepted === undefined || accepted.peer.signal.aborted) return undefined
    if (!registration.authenticatedPeers.has(accepted.peer)) {
      registration.authenticatedPeers.add(accepted.peer)
      accepted.peer.signal.addEventListener('abort', () => { registration.authenticatedPeers.delete(accepted.peer) }, { once: true })
    }
    return accepted
  }

  private registeredOrigin(request: ConnectionTrustRequest): TrustedOrigin | undefined {
    if (this.trustedOrigins.size === 0) return undefined
    const host = requestHeader(request, 'host')
    if (host === undefined) return undefined
    let url: URL
    try { url = new URL(`https://${host}`) } catch { return undefined }
    const canonical = host.toLowerCase()
    if (canonical !== url.host && canonical !== `${url.hostname}:443`) return undefined
    return this.trustedOrigins.get(url.origin)
  }

  private isSecure(request: ConnectionTrustRequest): boolean {
    return this.owner.get('webServer')?.protocol === 'https:' || this.registeredOrigin(request) !== undefined
  }

  private isTrusted(request: ConnectionTrustRequest): boolean {
    const carrier = this.owner.get('webServer')
    const registered = this.registeredOrigin(request)
    if (registered !== undefined) {
      // A registered proxy terminates HTTPS; forwarded headers cannot select this policy.
      const origin = requestHeader(request, 'origin')
      if (origin !== undefined && origin !== registered.url.origin) return false
      const url = registered.url
      return isTrustedApiRequest(request, [`${url.hostname}:${url.port || '443'}`], carrier?.host, 'https:')
    }
    return isTrustedApiRequest(request, this.trustedHosts, carrier?.host, carrier?.protocol ?? 'http:')
  }

  private publishPeer(interactions: ConnectionInteractions, origin: string | undefined): PeerId {
    const peer = new Peer(this.owner, { principal: { kind: 'owner' }, interactions })
    this.peers.set(peer.id, { peer, ownsSocket: false, ...origin === undefined ? {} : { origin } })
    return peer.id
  }

  /**
   * Authenticate and publish a credential before sending the connect redirect.
   * @param request - launch-token request on /connect.
   * @param response - response owned to completion.
   */
  authorizeConnect(request: ConnectionIndexRequest, response: ConnectionIndexResponse): void {
    if (!this.isTrusted(request) || this.disposed || this.registeredOrigin(request)?.authenticate !== undefined) {
      response.writeHead(this.disposed ? 401 : 403)
      response.end(this.disposed ? 'unauthorized' : 'forbidden')
      return
    }
    this.browserAuth.authorizeConnect(request, response,
      this.isSecure(request), interactions => this.publishPeer(interactions, this.registeredOrigin(request)?.url.origin))
  }

  /** Migrate an already verified old browser cookie before exposing any origin-owned authority.
   * @param request Index request carrying the old browser credential.
   * @returns Redirect with the committed replacement cookie, refusal, or no migration.
   */
  async restoreBrowser(request: ConnectionIndexRequest): Promise<Response | undefined> {
    if (this.disposed || request.method !== 'GET' || !this.isTrusted(request)) return undefined
    const registration = this.registeredOrigin(request)
    if (registration?.authenticate === undefined || registration.restore === undefined
      || this.authenticateRegistered(request, registration) !== undefined) return undefined
    const legacy = this.browserAuth.browserCredential(request, this.isSecure(request))
    if (legacy === undefined) return undefined
    let cookie: string | undefined
    try { cookie = await registration.restore(request, legacy) }
    catch (_error) { return new Response(null, { status: 503, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } }) }
    if (this.disposed || this.registeredOrigin(request) !== registration) return new Response(null, { status: 403,
      headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } })
    if (cookie === undefined) return undefined
    return new Response(null, { status: 303, headers: {
      location: './', 'set-cookie': cookie, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    } })
  }

  /** Authenticate an index request with the same trust policy as API admission. */
  authorizeIndex(request: ConnectionIndexRequest, response: ConnectionIndexResponse): boolean {
    if (!this.isTrusted(request) || this.disposed) {
      response.writeHead(this.disposed ? 401 : 403, { 'cache-control': 'no-store' })
      response.end(this.disposed ? 'unauthorized' : 'forbidden')
      return false
    }
    const registration = this.registeredOrigin(request)
    if (registration?.authenticate !== undefined) {
      const accepted = this.authenticateRegistered(request, registration)
      if (accepted === undefined) {
        response.writeHead(401, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
        response.end('dsh device authorization required; scan a new QR code on this PC.\n')
        return false
      }
      if (accepted.cookie !== undefined) response.writeHead(200, { 'set-cookie': accepted.cookie, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
      return true
    }
    return this.browserAuth.authorizeIndex(request, response, this.isSecure(request))
  }

  /** Add this process's launch token to the clean application URL. */
  authenticatedUrl(baseUrl: string): string {
    return this.browserAuth.authenticatedUrl(baseUrl)
  }

  /**
   * Compose one shared-channel Fetch handler from exact routes and its interceptor.
   * @param channel - shared channel mounted by Connection.
   * @returns Fetch handler that selects one owner or returns 404.
   */
  createSharedFetchHandler(
    channel: '/api',
  ): ConnectionFetchHandler {
    return {
      requestBodyMode: ({ method, url }) => {
        const route = this.fetchRoutes.get(url.pathname)
        return route?.methods.has(method) === true ? route.requestBody : 'buffered'
      },
      fetch: (request, peer) => {
        const pathname = new URL(request.url).pathname
        const route = this.fetchRoutes.get(pathname)
        if (route?.methods.has(request.method) === true) {
          // Exact routes bypass Gateway access checks, so only the owner reaches them.
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
          if (peer.principal.kind !== 'owner') return Promise.resolve(new Response('forbidden', { status: 403 }))
          return route.fetch(request)
        }
        const endpoint = endpointFromPath(channel, pathname)
        const interceptor = this.interceptors.get(channel)
        if (endpoint === undefined || interceptor === undefined || !interceptor.matches(endpoint)) {
          return Promise.resolve(new Response('not found', { status: 404 }))
        }
        return interceptor.fetchHandler.fetch(request, peer)
      },
    }
  }

  private registerFetchRoute(
    owner: Context,
    route: ConnectionFetchRoute,
  ): () => Promise<void> {
    assertFetchRoute(route)
    const registered: RegisteredFetchRoute = {
      methods: new Set(route.methods),
      requestBody: route.requestBody,
      fetch: route.fetch,
    }
    return owner.effect(() => {
      if (this.fetchRoutes.has(route.path)) {
        throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
      }
      this.fetchRoutes.set(route.path, registered)
      return () => { this.fetchRoutes.delete(route.path) }
    }, `client-connection: ${route.path} Fetch route`)
  }

  private register(
    owner: Context,
    channel: string,
    handler: ConnectionRpcHandler,
  ): () => Promise<void> {
    assertChannel(channel)
    const fetchHandler = rpcFetchHandler(channel, handler)
    const route: WebRoute = {
      kind: 'prefix',
      path: channel,
      handler: async (req, res) => {
        const admission = this.admit(req)
        if ('rejection' in admission) {
          res.writeHead(admission.rejection)
          res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        await bridge(req, res, fetchHandler, admission.peer)
      },
    }
    return owner.effect(
      () => owner.webServer.register(route),
      `client-connection: ${channel} rpc channel`,
    )
  }

  private registerInterceptor(
    owner: Context,
    channel: string,
    matches: ConnectionRpcEndpointMatcher,
    handler: ConnectionRpcHandler,
  ): () => Promise<void> {
    if (channel !== API_PATH) {
      throw new Error(`connection: invalid shared RPC channel ${JSON.stringify(channel)}`)
    }
    const interceptor: ConnectionRpcInterceptor = {
      matches,
      fetchHandler: rpcFetchHandler(channel, handler),
    }
    return owner.effect(() => {
      if (this.interceptors.has(channel)) {
        throw new Error(`connection: shared RPC channel ${JSON.stringify(channel)} already has an interceptor`)
      }
      this.interceptors.set(channel, interceptor)
      return () => {
        this.interceptors.delete(channel)
      }
    }, `client-connection: ${channel} rpc interceptor`)
  }
}

function requestHeader(request: ConnectionTrustRequest, name: string): string | undefined {
  if (request.headers instanceof Headers) return request.headers.get(name) ?? undefined
  const value = request.headers[name]
  return typeof value === 'string' ? value : undefined
}

function rpcFetchHandler(
  channel: string,
  handler: ConnectionRpcHandler,
): ConnectionFetchHandler {
  return {
    requestBodyMode: () => 'buffered',
    async fetch(request: Request, peer: PeerScope): Promise<Response> {
      const endpoint = endpointFromPath(channel, new URL(request.url).pathname)
      if (request.method !== 'POST' || endpoint === undefined) {
        return new Response('not found', { status: 404 })
      }

      const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (mediaType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }

      let body: unknown
      try {
        body = await request.json()
      } catch {
        return new Response('body is not JSON', { status: 400 })
      }

      const envelope = clientRequestSchema.safeParse(body)
      if (!envelope.success) {
        return invalidEnvelopeResponse(body, envelope.error.issues)
      }
      const message: ClientRequest = envelope.data
      if (message.method !== endpoint) {
        return errorResponse(message.rpcId, {
          code: 'gateway/bad-request',
          message: `method ${JSON.stringify(message.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
          details: { issues: [] },
        })
      }

      try {
        const result = await handler(endpoint, message.payload, request.signal, peer)
        return fullResponse(message.rpcId, result)
      } catch (error) {
        return new Response(`handler failure: ${String(error)}`, { status: 500 })
      }
    },
  }
}

function invalidEnvelopeResponse(body: unknown, issues: readonly object[]): Response {
  const rawId = (body as { rpcId?: unknown } | null)?.rpcId
  const rpcId = typeof rawId === 'string' ? RpcId(rawId) : INVALID_REQUEST_RPC_ID
  return errorResponse(rpcId, {
    code: 'gateway/bad-request',
    message: 'invalid client-request message',
    details: { issues },
  })
}

function endpointFromPath(channel: string, pathname: string): string | undefined {
  if (!pathname.startsWith(`${channel}/`)) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  const segments = endpoint.split('/')
  if (segments.some(segment =>
    segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT_PATTERN.test(segment))) {
    return undefined
  }
  return endpoint
}

function errorResponse(rpcId: RpcIdType, error: ConnectionRpcFailure): Response {
  return fullResponse(rpcId, { ok: false, error })
}

function fullResponse(rpcId: RpcIdType, result: Awaited<ReturnType<ConnectionRpcHandler>>): Response {
  if (!result.ok) {
    const body: ConnectionServerResponse = { type: 'server-response', rpcId, result }
    return Response.json(body)
  }
  const { attachments, ...success } = result
  const body: ConnectionServerResponse = { type: 'server-response', rpcId, result: success }
  if (attachments === undefined || attachments.length === 0) return Response.json(body)
  const parts = new FormData()
  const attachmentMetadata = attachments.map((attachment, index) => {
    const part = `bytes-${index}`
    // FileSystem bytes may have SharedArrayBuffer backing, which BlobPart excludes.
    parts.set(part, new Blob([new Uint8Array(attachment.bytes)]))
    return { path: [...attachment.path], codec: 'bytes' as const, part }
  })
  parts.set('metadata', JSON.stringify({ ...body, attachments: attachmentMetadata }))
  return new Response(parts)
}

function assertChannel(channel: string): void {
  if (!CHANNEL_PATTERN.test(channel) || channel === '/api') {
    throw new Error(`connection: invalid or reserved RPC channel ${JSON.stringify(channel)}`)
  }
}

function assertFetchRoute(route: ConnectionFetchRoute): void {
  if (endpointFromPath(API_PATH, route.path) === undefined) {
    throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route.path)}`)
  }
  if (route.methods.length === 0) {
    throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} declares no methods`)
  }
  const methods = new Set(route.methods)
  if (methods.size !== route.methods.length) {
    throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} repeats a method`)
  }
}
