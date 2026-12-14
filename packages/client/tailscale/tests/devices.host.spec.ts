/** Device grants outlive process and invitation rotations, but not explicit owner revocation. */
import { afterEach, expect, it, vi } from 'vitest'
import type { CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { TailscaleLink } from '../src/link-access.ts'

const origin = 'https://pc.example.ts.net:8443'
afterEach(() => { vi.restoreAllMocks() })
function storage() {
  const records = new Map<string, CredentialRecord>()
  const credentials = {
    async modifyRecord(key: string, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
  } as CredentialProvider
  return { records, credentials }
}
function token(link: TailscaleLink): string { return new URL(link.url(origin)).searchParams.get('token') ?? '' }
function request(cookie: string) { return { headers: { cookie: cookie.split(';')[0] ?? '' } } }

it('persists independent devices and remembered intent across restart and QR rotations, until explicitly revoked', async () => {
  const { records, credentials } = storage()
  const first = await TailscaleLink.create(credentials, 'desktop')
  await first.setEnabled(true)
  const invitation = token(first)
  const cookieA = await first.enroll(origin, invitation, 'iPhone Version/18 Safari/605')
  const cookieB = await first.enroll(origin, token(first), 'Android Chrome/130')
  expect(first.devices().map(device => device.name)).toEqual(['iPhone · Safari', 'Android · Chrome'])
  const restarted = await TailscaleLink.create(credentials, 'desktop')
  expect(restarted.enabled).toBe(true)
  const idA = restarted.authenticate(origin, request(cookieA))?.id
  expect(idA).toBeDefined()
  expect(restarted.authenticate(origin, request(cookieB))).toBeDefined()
  const beforeRotate = token(restarted)
  await restarted.rotate()
  expect(token(restarted)).not.toBe(beforeRotate)
  expect(restarted.authenticate(origin, request(cookieA))).toBeDefined()
  expect(restarted.authenticate(origin, request(cookieB))).toBeDefined()
  await restarted.revoke(idA!)
  expect(restarted.authenticate(origin, request(cookieA))).toBeUndefined()
  expect(restarted.authenticate(origin, request(cookieB))).toBeDefined()
  await expect(restarted.enroll(origin, invitation, 'iPhone')).rejects.toThrow('pairing-invalid')
  const third = await TailscaleLink.create(credentials, 'desktop')
  expect(third.authenticate(origin, request(cookieA))).toBeUndefined()
  expect(third.authenticate(origin, request(cookieB))).toBeDefined()
  const secretA = cookieA.split(';')[0]?.split('.')[1]
  expect(JSON.stringify([...records.values()])).not.toContain(secretA)
  expect(JSON.stringify(third.devices())).not.toContain('tokenHash')
})

it('consumes an invitation atomically even when two enrollments race', async () => {
  const { credentials } = storage()
  const link = await TailscaleLink.create(credentials, 'desktop')
  const invitation = token(link)
  const results = await Promise.allSettled([link.enroll(origin, invitation, 'A'), link.enroll(origin, invitation, 'B')])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(link.devices()).toHaveLength(1)
  expect(link.accepts(origin, invitation)).toBe(false)
})

it('does not publish a grant or consume an invitation when durable storage fails', async () => {
  const { credentials } = storage()
  const link = await TailscaleLink.create(credentials, 'desktop')
  const invitation = token(link)
  vi.spyOn(credentials, 'modifyRecord').mockRejectedValueOnce(new Error('disk unavailable'))
  await expect(link.enroll(origin, invitation, 'iPhone')).rejects.toThrow('disk unavailable')
  expect(link.devices()).toHaveLength(0)
  expect(token(link)).toBe(invitation)
})

it('binds credentials to origin/profile and does not expire them on the server', async () => {
  const { credentials } = storage()
  const link = await TailscaleLink.create(credentials, 'desktop')
  const cookie = await link.enroll(origin, token(link), 'Safari')
  expect(link.authenticate('https://other.example.ts.net:8443', request(cookie))).toBeUndefined()
  expect((await TailscaleLink.create(credentials, 'web')).authenticate(origin, request(cookie))).toBeUndefined()
  const pair = cookie.split(';')[0] ?? ''
  expect(link.authenticate(origin, { headers: { cookie: `${pair}; ${pair}` } })).toBeUndefined()
  expect(link.authenticate(origin, request(`${pair}x`))).toBeUndefined()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20 * 365 * 24 * 60 * 60 * 1000)
  expect(link.authenticate(origin, request(cookie))).toBeDefined()
})

it('migrates the original invitation secret without inventing device identities', async () => {
  const { credentials, records } = storage()
  const previous = await TailscaleLink.create(credentials, 'desktop')
  const url = previous.url(origin)
  const entry = [...records.entries()][0]!
  if (entry[1].kind !== 'grant' || typeof entry[1].payload !== 'object' || entry[1].payload === null || !('secret' in entry[1].payload)) throw new Error('missing fixture secret')
  records.set(entry[0], { kind: 'grant', payload: { version: 1, secret: entry[1].payload.secret } })
  const migrated = await TailscaleLink.create(credentials, 'desktop')
  expect(migrated.url(origin)).toBe(url)
  expect(migrated.enabled).toBe(false)
  expect(migrated.devices()).toEqual([])
})
