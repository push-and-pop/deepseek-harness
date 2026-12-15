/** Real Loader, frontend, carrier and authentication; only external boundaries are mocked. */
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { BrowserAuth } from '@deepseek-ai/dsh-host-authentication-token/src/browser-auth.ts'
import type { TailscaleStatus } from '../src/types.ts'
import { TailscaleLink } from '../src/link-access.ts'
import { boot, privateRequest, readyDriver, startPrivate } from './loader.fixture.host.ts'

afterEach(() => { vi.restoreAllMocks() })
const origin = 'https://pc.example.ts.net:8443'
async function manage(f: { base: string; cookie: string }, action: string, body: object = {}): Promise<TailscaleStatus> {
  const response = await fetch(`${f.base}/tailscale/${action}`, {
    method: action === 'status' ? 'GET' : 'POST', headers: { cookie: f.cookie, 'content-type': 'application/json' },
    ...action === 'status' ? {} : { body: JSON.stringify(body) },
  })
  expect(response.status).toBe(200)
  return await response.json() as TailscaleStatus
}
function pair(headers: { 'set-cookie'?: string[] | undefined }): string {
  const value = headers['set-cookie']?.[0]?.split(';')[0]
  if (value === undefined) throw new Error('fixture missing device cookie')
  return value
}
/** Process launch URL of one Host root, as its Token provider advertises it. */
async function launchUrl(ctx: Context, base: string): Promise<string> {
  return (await BrowserAuth.create(ctx[Context.root], ctx.credentials, 30)).authenticatedUrl(base)
}
async function legacyCookie(f: Awaited<ReturnType<typeof boot>>): Promise<string> {
  const auth = await BrowserAuth.create(f.ctx[Context.root], f.ctx.credentials, 30)
  let cookie: string | undefined
  expect(auth.authorizeIndex({
    method: 'GET', url: auth.authenticatedUrl(origin), headers: { host: new URL(origin).host },
  }, {
    writeHead(status, headers) {
      expect(status).toBe(303)
      cookie = (Array.isArray(headers?.['set-cookie']) ? headers['set-cookie'][0] : headers?.['set-cookie'])?.split(';')[0]
    },
    end() {},
  })).toBe(false)
  if (cookie === undefined) throw new Error('fixture missing legacy cookie')
  return cookie
}

it('protects local management with browser authentication and rejects cross-site or remote management', async () => {
  const f = await boot()
  expect((await fetch(`${f.base}/tailscale/status`)).status).toBe(401)
  expect(await manage(f, 'status')).toMatchObject({ state: 'not-installed', autoStart: false, devices: [] })
  expect((await fetch(`${f.base}/tailscale/status`, { headers: { cookie: f.cookie, origin: 'https://attacker.example' } })).status).toBe(403)
  expect((await fetch(`${f.base}/tailscale/status`, { headers: { cookie: f.cookie, 'x-forwarded-host': 'phone.example.ts.net' } })).status).toBe(403)
  expect((await privateRequest(f.base, 'https://phone.example.ts.net:8443/tailscale/status', { cookie: f.cookie })).status).toBe(403)
  expect(f.serve).not.toHaveBeenCalled()
})

it('validates command bodies and methods, and unloading removes management routes', async () => {
  const f = await boot()
  const headers = { cookie: f.cookie, 'content-type': 'application/json' }
  expect((await fetch(`${f.base}/tailscale/start`, { headers })).status).toBe(405)
  for (const body of ['{', 'null', '[]', '{"command":"funnel"}', `{"x":"${'a'.repeat(1100)}"}`]) {
    expect((await fetch(`${f.base}/tailscale/start`, { method: 'POST', headers, body })).status).toBe(400)
  }
  expect(await manage(f, 'start')).toMatchObject({ state: 'not-installed', autoStart: true })
  expect(f.serve).not.toHaveBeenCalled()
  expect((await fetch(`${f.base}/tailscale/revoke`, { method: 'POST', headers, body: '{"id":"invalid"}' })).status).toBe(400)
  const row = [...f.ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-client-tailscale')
  await row!.fiber!.dispose()
  expect((await fetch(`${f.base}/tailscale/status`, { headers })).status).toBe(404)
})

it('restores authorized devices and remote access after restart, while QR refresh changes only the invitation', async () => {
  const first = await boot(undefined, readyDriver())
  const link = await startPrivate(first)
  const login = await privateRequest(first.base, link)
  expect(login.status).toBe(303)
  expect(login.headers.location).toBe('/')
  expect(login.headers['set-cookie']?.[0]).toContain('HttpOnly; SameSite=Strict; Secure')
  const cookie = pair(login.headers)
  const authorized = await privateRequest(first.base, `${origin}/`, { cookie })
  expect(authorized.status).toBe(200)
  expect(authorized.body).toContain('authenticated fixture')
  expect(authorized.headers['set-cookie']?.[0]).toContain('Max-Age=34560000')
  expect((await privateRequest(first.base, link)).status).toBe(401)
  const rotated = await manage(first, 'rotate')
  expect(rotated.url).not.toBe(link)
  expect(rotated.devices).toHaveLength(1)
  const launch = await launchUrl(first.ctx, origin)
  await first.close()
  const second = await boot(first.records, readyDriver())
  expect(await manage(second, 'status')).toMatchObject({ state: 'running', autoStart: true })
  expect(await launchUrl(second.ctx, origin)).not.toBe(launch)
  expect((await privateRequest(second.base, `${origin}/`, { cookie })).status).toBe(200)
  expect((await privateRequest(second.base, `${origin}/api/phone-probe`, { cookie })).status).toBe(200)
  expect((await privateRequest(second.base, `${origin}/`)).status).toBe(401)
  expect((await privateRequest(second.base, rotated.url!, { host: 'evil.example' })).status).toBe(403)
  expect((await privateRequest(second.base, rotated.url!, { origin: 'https://evil.example' })).status).toBe(403)
  expect((await privateRequest(second.base, rotated.url!, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  expect((await privateRequest(second.base, `${rotated.url}&token=duplicate`)).status).toBe(401)
  expect((await privateRequest(second.base, rotated.url!, {}, 'POST')).status).toBe(405)
})

it('revokes only the selected device, aborts its live Peer, and rejects both old cookies and consumed QR codes', async () => {
  const f = await boot(undefined, readyDriver())
  const firstLink = await startPrivate(f)
  const cookieA = pair((await privateRequest(f.base, firstLink)).headers)
  const secondLink = (await manage(f, 'status')).url!
  const cookieB = pair((await privateRequest(f.base, secondLink)).headers)
  const admission = f.ctx.connection.admit({ headers: { host: new URL(origin).host, cookie: cookieA } })
  if ('rejection' in admission) throw new Error('fixture device rejected')
  const devices = (await manage(f, 'status')).devices!
  await manage(f, 'revoke', { id: devices[0]!.id })
  expect(admission.peer.signal.aborted).toBe(true)
  expect((await privateRequest(f.base, `${origin}/api/phone-probe`, { cookie: cookieA })).status).toBe(401)
  expect((await privateRequest(f.base, `${origin}/api/phone-probe`, { cookie: cookieB })).status).toBe(200)
  expect((await privateRequest(f.base, firstLink, { cookie: cookieA })).status).toBe(401)
  for (const action of ['status', 'start', 'stop', 'rotate', 'revoke']) {
    expect((await privateRequest(f.base, `${origin}/tailscale/${action}`, { cookie: cookieB }, action === 'status' ? 'GET' : 'POST')).status).toBe(403)
  }
})

it('does not automatically reopen remote access after the owner explicitly disables it', async () => {
  const first = await boot(undefined, readyDriver())
  await startPrivate(first)
  expect(await manage(first, 'stop')).toMatchObject({ autoStart: false })
  await first.close()
  const driver = readyDriver()
  const serve = vi.spyOn(driver, 'serve')
  const restarted = await boot(first.records, driver)
  expect(await manage(restarted, 'status')).toMatchObject({ state: 'ready', autoStart: false })
  expect(serve).not.toHaveBeenCalled()
})

it('lets a newer stop win while an older enable is waiting for its durable write', async () => {
  const driver = readyDriver()
  const serve = vi.spyOn(driver, 'serve')
  const f = await boot(undefined, driver)
  const entered = Promise.withResolvers<undefined>()
  const stopped = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  const modify = f.ctx.credentials.modifyRecord.bind(f.ctx.credentials)
  vi.spyOn(f.ctx.credentials, 'modifyRecord').mockImplementationOnce(async (key, mutate) => {
    entered.resolve(undefined)
    await resume.promise
    return modify(key, mutate)
  })
  const save = TailscaleLink.prototype.setEnabled
  vi.spyOn(TailscaleLink.prototype, 'setEnabled').mockImplementation(function (this: TailscaleLink, enabled) {
    if (!enabled) stopped.resolve(undefined)
    return save.call(this, enabled)
  })
  const headers = { cookie: f.cookie, 'content-type': 'application/json' }
  const enabling = fetch(`${f.base}/tailscale/start`, { method: 'POST', headers, body: '{}' })
  await entered.promise
  const disabling = fetch(`${f.base}/tailscale/stop`, { method: 'POST', headers, body: '{}' })
  await stopped.promise
  resume.resolve(undefined)
  await Promise.all([enabling, disabling])
  expect(await manage(f, 'status')).toMatchObject({ state: 'ready', autoStart: false })
  expect(serve).not.toHaveBeenCalled()
})

it('closes live access even when a storage error prevents saving disabled state', async () => {
  const f = await boot(undefined, readyDriver())
  const link = await startPrivate(f)
  const cookie = pair((await privateRequest(f.base, link)).headers)
  vi.spyOn(f.ctx.credentials, 'modifyRecord').mockRejectedValueOnce(new Error('disk unavailable'))
  const response = await fetch(`${f.base}/tailscale/stop`, {
    method: 'POST', headers: { cookie: f.cookie, 'content-type': 'application/json' }, body: '{}',
  })
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ state: 'error', code: 'link-storage-error', autoStart: true })
  expect((await privateRequest(f.base, `${origin}/api/phone-probe`, { cookie })).status).toBe(403)
  expect((await manage(f, 'status')).state).not.toBe('running')
})

it('upgrades a still-valid existing browser without another scan and does not revive its revoked legacy credential', async () => {
  const f = await boot(undefined, readyDriver())
  const legacy = await legacyCookie(f)
  const oldLink = await startPrivate(f)
  expect((await privateRequest(f.base, `${origin}/api/phone-probe`, { cookie: legacy })).status).toBe(401)
  const migrated = await privateRequest(f.base, `${origin}/`, { cookie: legacy, 'user-agent': 'iPhone Safari/605' })
  expect(migrated.status).toBe(303)
  const cookie = pair(migrated.headers)
  expect((await privateRequest(f.base, `${origin}/`, { cookie })).status).toBe(200)
  // A lost first response can safely retry the same verified old credential.
  expect(pair((await privateRequest(f.base, `${origin}/`, { cookie: legacy })).headers)).toBe(cookie)
  expect(pair((await privateRequest(f.base, oldLink, { cookie: legacy })).headers)).toBe(cookie)
  const device = (await manage(f, 'status')).devices![0]!
  await manage(f, 'revoke', { id: device.id })
  expect((await privateRequest(f.base, `${origin}/`, { cookie: legacy })).status).toBe(401)
  expect((await privateRequest(f.base, `${origin}/`, { cookie: `${legacy}; ${cookie}` })).status).toBe(401)
  expect((await privateRequest(f.base, oldLink, { cookie: legacy })).status).toBe(401)
})
