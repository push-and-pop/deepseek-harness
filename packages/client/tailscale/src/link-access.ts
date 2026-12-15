/** Profile-owned single-use pairing invitations and independently revocable browser credentials. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { credentialKey, type CredentialKey, type CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ConnectionTrustRequest } from '@deepseek-ai/dsh-client-connection'
import type { TailscaleDevice } from './types.ts'
import { isObject, TailscaleError } from './protocol.ts'

interface Device extends TailscaleDevice { readonly origin: string; readonly tokenHash: string }
interface AccessState {
  readonly version: 2
  readonly secret: string
  readonly enabled: boolean
  readonly devices: readonly Device[]
  readonly legacy: readonly string[]
}
const SECRET = /^[a-f0-9]{64}$/u
const ID = /^[a-f0-9]{32}$/u
const TOKEN = /^[A-Za-z0-9_-]{43}$/u
const COOKIE_SECONDS = 400 * 24 * 60 * 60

function secret(): string { return randomBytes(32).toString('hex') }
function digest(value: string): string { return createHash('sha256').update(value).digest('hex') }
function equal(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
function invitation(key: string, origin: string): string {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(`dsh-tailscale-browser-link-v1\0${origin}`).digest('base64url')
}
function state(record: CredentialRecord | undefined): AccessState {
  if (record?.kind !== 'grant' || !isObject(record.payload) || typeof record.payload.secret !== 'string'
    || !SECRET.test(record.payload.secret)) throw new TailscaleError('link-storage-error')
  const savedSecret = record.payload.secret
  const value = record.payload
  if (value.version === 1) return { version: 2, secret: savedSecret, enabled: false, devices: [], legacy: [] }
  if (value.version !== 2 || typeof value.enabled !== 'boolean' || !Array.isArray(value.devices) || value.devices.length > 100) {
    throw new TailscaleError('link-storage-error')
  }
  const legacy: unknown = value.legacy ?? []
  if (!Array.isArray(legacy) || legacy.length > 1000 || !legacy.every((hash): hash is string => typeof hash === 'string' && SECRET.test(hash))) {
    throw new TailscaleError('link-storage-error')
  }
  const devices: Device[] = []
  for (const device of value.devices) {
    if (!isObject(device) || typeof device.id !== 'string' || !ID.test(device.id)
      || typeof device.name !== 'string' || device.name.length > 120
      || typeof device.createdAt !== 'number' || !Number.isSafeInteger(device.createdAt) || device.createdAt < 0
      || typeof device.origin !== 'string' || !device.origin.startsWith('https://')
      || typeof device.tokenHash !== 'string' || !SECRET.test(device.tokenHash)
      || devices.some(existing => existing.id === device.id)) throw new TailscaleError('link-storage-error')
    devices.push({ id: device.id, name: device.name, createdAt: device.createdAt, origin: device.origin, tokenHash: device.tokenHash })
  }
  return { version: 2, secret: savedSecret, enabled: value.enabled, devices, legacy }
}
function header(request: ConnectionTrustRequest, name: string): string | undefined {
  if (request.headers instanceof Headers) return request.headers.get(name) ?? undefined
  const value = request.headers[name]
  return typeof value === 'string' ? value : undefined
}
function cookieName(origin: string): string { return `__Host-dsh-tailscale-${digest(origin)}` }
function cookieValue(origin: string, request: ConnectionTrustRequest): string | undefined {
  const name = cookieName(origin)
  const found = (header(request, 'cookie') ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`))
  return found.length === 1 ? found[0]?.slice(name.length + 1) : undefined
}
function deviceName(agent: string): string {
  const platform = /iPad/u.test(agent) ? 'iPad' : /iPhone/u.test(agent) ? 'iPhone' : /Android/u.test(agent) ? 'Android'
    : /Windows/u.test(agent) ? 'Windows' : /Macintosh/u.test(agent) ? 'Mac' : 'Browser'
  const browser = /Edg\//u.test(agent) ? 'Edge' : /Chrome\/|CriOS\//u.test(agent) ? 'Chrome'
    : /Firefox\/|FxiOS\//u.test(agent) ? 'Firefox' : /Safari\//u.test(agent) ? 'Safari' : 'Browser'
  return platform === browser ? platform : `${platform} · ${browser}`
}

/** Persistent grants have no server-side expiry; only the local owner can remove them. */
export class TailscaleLink {
  private pending: Promise<void> = Promise.resolve()
  private constructor(
    private readonly credentials: CredentialProvider, private readonly key: CredentialKey, private current: AccessState,
  ) {}

  /** Load this profile's grants, migrating the old invitation secret without replacing it.
   * @param credentials Durable, locked Host credential storage.
   * @param profile Profile name within this Harness home.
   * @returns Initialized device and invitation owner.
   */
  static async create(credentials: CredentialProvider, profile: string): Promise<TailscaleLink> {
    const key = credentialKey('tailscale-link', `profile-${digest(profile)}`)
    const record = await credentials.modifyRecord(key, current => Promise.resolve({ kind: 'grant', payload: current === undefined
      ? { version: 2, secret: secret(), enabled: false, devices: [], legacy: [] } : state(current) }))
    return new TailscaleLink(credentials, key, state(record))
  }

  /** Whether the local owner requested automatic restoration after restart. */
  get enabled(): boolean { return this.current.enabled }
  /** Public metadata excludes credential secrets and hashes.
   * @returns Authorized browser records.
   */
  devices(): readonly TailscaleDevice[] { return this.current.devices.map(({ id, name, createdAt }) => ({ id, name, createdAt })) }
  /** Build the current single-use invitation.
   * @param origin Active exact HTTPS origin.
   * @returns Private pairing URL.
   */
  url(origin: string): string {
    const url = new URL('/tailscale/connect', origin)
    url.searchParams.set('token', invitation(this.current.secret, origin))
    return url.href
  }
  /** Verify an invitation.
   * @param origin Active exact origin.
   * @param token Presented token.
   * @returns Whether it is current.
   */
  accepts(origin: string, token: string): boolean { return equal(invitation(this.current.secret, origin), token) }
  /** Persist user intent independently from process shutdown.
   * @param enabled Requested connection state.
   */
  async setEnabled(enabled: boolean): Promise<void> { await this.modify(value => ({ ...value, enabled })) }
  /** Rotate only the invitation; existing device grants remain unchanged. */
  async rotate(): Promise<void> { await this.modify(value => ({ ...value, secret: secret() })) }
  /** Remove one device permanently.
   * @param id Public device identifier, never a credential.
   */
  async revoke(id: string): Promise<void> {
    await this.modify(value => ({ ...value, devices: value.devices.filter(device => device.id !== id) }))
  }

  /** Validate a browser credential without a disk write on every RPC.
   * @param origin Active registered origin.
   * @param request Cookie-bearing HTTP or socket request.
   * @returns Device id and renewal cookie, or undefined for missing/revoked/wrong-origin credentials.
   */
  authenticate(origin: string, request: ConnectionTrustRequest): { id: string; cookie: string } | undefined {
    const value = cookieValue(origin, request)
    if (value === undefined) return undefined
    const parts = value.split('.')
    const [id, token] = parts
    if (parts.length !== 2 || id === undefined || token === undefined || !ID.test(id) || !TOKEN.test(token)) return undefined
    const device = this.current.devices.find(candidate => candidate.id === id && candidate.origin === origin)
    if (device === undefined || !equal(device.tokenHash, digest(token))) return undefined
    return { id, cookie: this.cookie(origin, value) }
  }

  /** Commit a device before exposing its credential; successful pairing consumes the invitation.
   * @param origin Active exact HTTPS origin.
   * @param token Current pairing token.
   * @param agent User-Agent used only for a bounded display label, never identity.
   * @returns The new browser cookie after durable storage succeeds.
   */
  async enroll(origin: string, token: string, agent: string): Promise<string> {
    const id = randomBytes(16).toString('hex')
    const credential = randomBytes(32).toString('base64url')
    await this.modify((value) => {
      if (!equal(invitation(value.secret, origin), token)) throw new TailscaleError('pairing-invalid')
      if (value.devices.length >= 100) throw new TailscaleError('device-limit')
      return { ...value, secret: secret(), devices: [...value.devices, {
        id, name: deviceName(agent), createdAt: Date.now(), origin, tokenHash: digest(credential),
      }] }
    })
    return this.cookie(origin, `${id}.${credential}`)
  }

  /** Migrate a credential that Connection has already verified; retain a replay tombstone after device removal.
   * @param origin Verified HTTPS audience.
   * @param legacy Verified legacy Cookie header, of which this origin's own device cookie is never part.
   * @param agent Display-only User-Agent.
   * @returns Replacement device cookie, or undefined if this legacy credential was revoked or limits are reached.
   */
  async migrate(origin: string, legacy: string, agent: string): Promise<string | undefined> {
    // Connection hands over the request's whole Cookie header. A browser that already holds this origin's
    // device cookie sends it alongside the legacy login, so the tombstone binds only the legacy names.
    const name = cookieName(origin)
    const credential = (legacy.split(';').map(part => part.trim()).filter(part => part !== '' && !part.startsWith(`${name}=`))
      .join('; '))
    if (credential === '') return undefined
    const fingerprint = digest(credential)
    const id = digest(`legacy-id\\0${credential}`).slice(0, 32)
    const token = createHash('sha256').update(`legacy-token\\0${credential}`).digest('base64url')
    let allowed = false
    await this.modify((value) => {
      if (value.legacy.includes(fingerprint)) {
        allowed = value.devices.some(device => device.id === id && device.origin === origin)
        return value
      }
      if (value.legacy.length >= 1000 || value.devices.length >= 100) return value
      allowed = true
      return { ...value, secret: secret(), legacy: [...value.legacy, fingerprint], devices: [...value.devices, {
        id, origin, name: deviceName(agent), createdAt: Date.now(), tokenHash: digest(token),
      }] }
    })
    return allowed ? this.cookie(origin, `${id}.${token}`) : undefined
  }

  private cookie(origin: string, value: string): string {
    return `${cookieName(origin)}=${value}; Max-Age=${COOKIE_SECONDS}; Path=/; HttpOnly; SameSite=Strict; Secure`
  }
  private modify(change: (value: AccessState) => AccessState): Promise<void> {
    const operation = this.pending.then(async () => {
      const record = await this.credentials.modifyRecord(this.key, current => Promise.resolve({ kind: 'grant', payload: change(state(current)) }))
      this.current = state(record)
    })
    this.pending = operation.catch(() => {})
    return operation
  }
}

/** Pair or resume a device, then remove the one-use invitation from browser history.
 * @param req Original proxy request preserving Host.
 * @param res Owned response.
 * @param origin Active private origin, absent while remote access is off.
 * @param link Persistent grant owner.
 * @param stillActive Recheck origin registration after committing a new grant.
 */
export async function authorizeStableLink(
  req: IncomingMessage, res: ServerResponse, origin: string | undefined, link: TailscaleLink, stillActive: () => string | undefined,
): Promise<void> {
  const reject = (status: number): void => {
    res.writeHead(status, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    res.end()
  }
  if (req.method !== 'GET') { res.setHeader('allow', 'GET'); reject(405); return }
  if (origin === undefined || !link.enabled) { reject(403); return }
  const expected = new URL(origin)
  const incoming = req.headers.host?.toLowerCase()
  if ((incoming !== expected.host && (expected.port !== '' || incoming !== `${expected.host}:443`))
    || (req.headers.origin !== undefined && req.headers.origin !== origin)
    || req.headers['sec-fetch-site'] === 'cross-site') { reject(403); return }
  let url: URL
  try { url = new URL(req.url ?? '', origin) }
  catch (_error) { reject(400); return }
  if (url.origin !== origin || url.pathname !== '/tailscale/connect') { reject(401); return }
  const tokens = url.searchParams.getAll('token')
  if (tokens.length > 1) { reject(401); return }
  let cookie = link.authenticate(origin, req)?.cookie
  if (cookie === undefined) {
    if (tokens.length !== 1 || !link.accepts(origin, tokens[0] ?? '')) { reject(401); return }
    try { cookie = await link.enroll(origin, tokens[0] ?? '', req.headers['user-agent'] ?? '') }
    catch (error) { reject(error instanceof TailscaleError && error.code === 'pairing-invalid' ? 401 : 503); return }
  }
  if (stillActive() !== origin || !link.enabled) { reject(403); return }
  res.writeHead(303, { location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'set-cookie': cookie })
  res.end()
}
