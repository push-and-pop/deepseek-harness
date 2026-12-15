/** Host registry and HTTP adapter for generic Connection RPC channels. */

import { Context, Service } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionInteractions } from './connect-protocol.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ClientRequest, RpcId as RpcIdType } from './rpc.ts'
import { clientRequestSchema } from './rpc-schema.ts'
import { bridge } from './http-bridge.ts'
import { isRemoteAuthority, isTrustedApiRequest } from './api-request-trust.ts'
import { API_PATH } from './api-path.ts'
import { Peer } from './peer.ts'
import type { ConnectionAuthentication } from './authentication.ts'
import type {
  PeerAdmission,
  ConnectionFetchRoute,
  ConnectionFetchHandler,
  HostConnectionFetch,
  ConnectionRpcEndpointMatcher,
  ConnectionRpcFailure,
  ConnectionRpcHandler,
  ConnectionRpcResult,
  ConnectionTrustRequest,
  HostConnectionHandle,
  TrustedOriginOptions,
  BrowserRestoreRequest,
  HostConnectionRpc,
} from './rpc.ts'

/** One exact HTTPS proxy origin, retained while any registration holds it. */
interface TrustedOrigin {
  readonly url: URL
  readonly registrations: Set<symbol>
  readonly authenticate: TrustedOriginOptions['authenticate']
  readonly restore: TrustedOriginOptions['restore']
  readonly authenticatedPeers: Set<PeerScope>
}

const INVALID_REQUEST_RPC_ID = brandString<RpcIdType>('invalid-request')
const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

/** Read one request header from either carrier representation. */
function requestHeader(request: ConnectionTrustRequest, name: string): string | undefined {
  if (request.headers instanceof Headers) return request.headers.get(name) ?? undefined
  const value = request.headers[name]
  return typeof value === 'string' ? value : undefined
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
  /** Connection-owned Peer for trusted in-process callers, not network authentication. */
  readonly browserPeer: PeerScope
  readonly authentication: ConnectionAuthentication
  private readonly owner: Context
  /**
   * Same object as {@link authentication}, read without the service proxy.
   *
   * The proxy forwards any `connection.<name>` property to the nested service of that name, so
   * `this.authentication` inside a method would demand `connection.authentication` from the
   * *calling* fiber. Internal verification must not depend on the caller's injection.
   */
  private readonly verifier: ConnectionAuthentication
  private disposed = false
  private readonly interceptors = new Map<string, ConnectionRpcInterceptor>()
  private readonly fetchRoutes = new Map<string, RegisteredFetchRoute>()
  private readonly trustedOrigins = new Map<string, TrustedOrigin>()

  /**
   * Whether configuration or a live HTTPS proxy registration grants a remote authority.
   * @returns true for a remote `trustedHosts` entry or a registered non-loopback origin.
   */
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
      if (existing !== undefined
        && (existing.authenticate !== options?.authenticate || existing.restore !== options?.restore)) {
        throw new Error('connection: a trusted origin cannot mix different browser authentication owners')
      }
      const registration = existing ?? {
        url,
        registrations: new Set<symbol>(),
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
        await Promise.all([...registration.authenticatedPeers].map(peer => peer.dispose()))
      }
    }, `client-connection: trusted origin ${key}`)
  }

  /**
   * Provide the Host half over the active HTTP server.
   * @param ctx - owning Connection plugin context.
   * @param trustedHosts - deployment authorities accepted by the Host/Origin fence.
   */
  constructor(
    ctx: Context,
    private readonly trustedHosts: readonly string[],
  ) {
    super(ctx, 'connection')
    this.owner = ctx
    this.authentication = ctx['connection.authentication']
    this.verifier = this.authentication
    this.browserPeer = new Peer(ctx, { principal: { kind: 'owner' } })
    ctx.effect(() => async () => {
      this.disposed = true
      const originPeers = [...this.trustedOrigins.values()].flatMap(registration => [...registration.authenticatedPeers])
      this.trustedOrigins.clear()
      await Promise.all([this.browserPeer, ...originPeers].map(peer => peer.dispose()))
    }, 'client-connection: Peer scopes')
    ctx.on('webserver/authorize', (request, policy) => {
      const facts = { ...request, url: request.url.href }
      if (!this.isTrustedRequest(facts)) return { kind: 'deny', status: 403 }
      if (policy === 'anonymous') return { kind: 'allow' }
      const admission = this.admission(facts)
      return 'rejection' in admission
        ? { kind: 'deny', status: admission.rejection }
        : { kind: 'allow', peer: admission.peer }
    })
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

  /** Apply the carrier source policy and accept the first successful provider. */
  admit(request: ConnectionTrustRequest): PeerAdmission {
    return this.admission(request)
  }

  /** Apply the source policy, preferring an origin-owned authenticator. */
  private admission(request: ConnectionTrustRequest): PeerAdmission {
    if (!this.isTrustedRequest(request)) return { rejection: 403 }
    if (this.disposed) return { rejection: 401 }
    const registration = this.registeredOrigin(request)
    if (registration?.authenticate !== undefined) {
      const accepted = this.authenticateRegistered(request, registration)
      return accepted === undefined ? { rejection: 401 } : { peer: accepted.peer }
    }
    return this.verifier.authenticate(request)
  }

  /** Run a registered authenticator and retain its Peer for origin release. */
  private authenticateRegistered(
    request: ConnectionTrustRequest,
    registration: TrustedOrigin,
  ): { readonly peer: PeerScope; readonly cookie?: string } | undefined {
    const accepted = registration.authenticate?.(request)
    if (accepted === undefined || accepted.peer.signal.aborted) return undefined
    if (!registration.authenticatedPeers.has(accepted.peer)) {
      registration.authenticatedPeers.add(accepted.peer)
      accepted.peer.signal.addEventListener(
        'abort',
        () => { registration.authenticatedPeers.delete(accepted.peer) },
        { once: true },
      )
    }
    return accepted
  }

  /** The origin registration matching this request's Host, if any. */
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

  /** Migrate an already verified old browser credential before exposing an origin-owned authority.
   * @param request Trusted request carrying a browser credential a login provider already verified.
   * @returns Redirect with the committed replacement cookie, refusal, or no migration.
   */
  async restoreBrowser(request: BrowserRestoreRequest): Promise<Response | undefined> {
    if (this.disposed || request.method !== 'GET' || !this.isTrustedRequest(request)) return undefined
    const registration = this.registeredOrigin(request)
    if (registration?.restore === undefined || this.authenticateRegistered(request, registration) !== undefined) {
      return undefined
    }
    if ('rejection' in this.verifier.authenticate(request)) return undefined
    const legacy = requestHeader(request, 'cookie')
    if (legacy === undefined) return undefined
    let cookie: string | undefined
    try { cookie = await registration.restore(request, legacy) }
    catch (_error) {
      return new Response(null, {
        status: 503, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
      })
    }
    if (this.disposed) {
      return new Response(null, {
        status: 401, headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
      })
    }
    if (cookie === undefined) return undefined
    return new Response(null, {
      status: 303,
      headers: {
        location: './', 'set-cookie': cookie, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      },
    })
  }

  /** Create one in-process Peer owned by the Context that read this service. */
  createPeer(options: {
    readonly principal: Principal
    readonly interactions?: ConnectionInteractions
  }): PeerScope {
    if (this.disposed) throw new Error('connection: cannot create a Peer after disposal')
    return new Peer(this.ctx, options)
  }

  /** Check the deployment's request-source policy without credential verification. */
  private isTrustedRequest(request: ConnectionTrustRequest): boolean {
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
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer === undefined || res.destroyed) return
        await bridge(req, res, fetchHandler, peer)
      },
    }
    return owner.effect(() => {
      const webServer = owner.get('webServer')
      if (webServer === undefined) throw new Error('connection: RPC channels require a WebServer')
      return webServer.register(route)
    }, `client-connection: ${channel} rpc channel`)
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
  const rpcId = typeof rawId === 'string' ? brandString<RpcIdType>(rawId) : INVALID_REQUEST_RPC_ID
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
