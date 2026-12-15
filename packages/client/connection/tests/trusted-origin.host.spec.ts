/** Explicit HTTPS proxy trust without forwarded-header authentication. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { apply, inject, type ConnectionTrustRequest, type HostConnectionService, type PeerScope } from '../src/index.ts'
import { provideBrowserCredentials } from './browser-credentials.ts'

const ORIGIN = 'https://workstation.example.ts.net'
const HOST = 'workstation.example.ts.net'

/** One proxy origin's own peer, standing in for a device provider's identity. */
function issuedPeer(connection: HostConnectionService): PeerScope {
  return connection.createPeer({ principal: { kind: 'owner' } })
}

/** Trust `origin`, admitting `cookie` as a peer this origin owns. */
function trustOrigin(connection: HostConnectionService, origin: string, cookie: string): () => Promise<void> {
  const peer = issuedPeer(connection)
  return connection.registerTrustedOrigin(origin, {
    authenticate: (request: ConnectionTrustRequest) => {
      const headers = request.headers
      const sent = headers instanceof Headers ? headers.get('cookie') : headers['cookie']
      return sent === cookie ? { peer } : undefined
    },
  })
}

async function withConnection(
  run: (ctx: Context, connection: HostConnectionService) => Promise<void>,
  trustedHosts: string[] = [],
): Promise<void> {
  const ctx = new Context()
  provideBrowserCredentials(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply }, { trustedHosts })
  try { await fiber.await(); await run(ctx, ctx.connection as HostConnectionService) }
  finally { await fiber.dispose() }
}

function peerOf(connection: HostConnectionService, headers: Record<string, string>): PeerScope {
  const admitted = connection.admit({ headers })
  if ('rejection' in admitted) throw new Error('test browser was not admitted')
  return admitted.peer
}

describe('registered HTTPS proxy origins', () => {
  it('requires an explicit exact authority grant before admitting a browser credential', async () => {
    await withConnection(async (_ctx, connection) => {
      const cookie = 'dsh-auth-fixture=secret'
      // No registration yet: the public authority is outside every accepted fence.
      expect(connection.admit({ headers: { host: HOST } })).toEqual({ rejection: 403 })
      const release = trustOrigin(connection, `${ORIGIN}/`, cookie)
      try {
        expect(connection.allowsRemoteAuthorities).toBe(true)
        for (const host of [`${HOST}:444`, `other.${HOST}`, '127.0.0.1:443']) {
          expect(connection.admit({ headers: { host, origin: ORIGIN } })).toEqual({ rejection: 403 })
        }
        expect(peerOf(connection, { host: HOST, cookie })).toBeDefined()
        expect(connection.admit({ headers: { host: HOST, cookie: `${cookie}x` } })).toEqual({ rejection: 401 })
      } finally { await release() }
    })
  })

  it('rejects cross-origin and HTTP-origin requests without trusting forwarded headers', async () => {
    await withConnection(async (_ctx, connection) => {
      const cookie = 'dsh-auth-fixture=secret'
      const release = trustOrigin(connection, ORIGIN, cookie)
      try {
        for (const origin of [`http://${HOST}`, 'https://attacker.example', 'null']) {
          const headers = { host: HOST, origin, cookie, 'x-forwarded-proto': 'https', 'x-forwarded-host': HOST }
          expect(connection.admit({ headers })).toEqual({ rejection: 403 })
        }
        expect(connection.admit({ headers: { host: HOST, origin: ORIGIN, cookie, 'sec-fetch-site': 'cross-site' } }))
          .toEqual({ rejection: 403 })
        expect(connection.admit({ headers: { host: HOST, cookie, 'x-forwarded-proto': 'http' } })).toHaveProperty('peer')
        expect(connection.admit({ headers: { host: 'unregistered.example', cookie, 'x-forwarded-host': HOST, 'x-forwarded-proto': 'https' } }))
          .toEqual({ rejection: 403 })
      } finally { await release() }
    })
  })

  it('owns overlapping grants in each caller fiber and refuses subsequent access after the last release', async () => {
    await withConnection(async (ctx, connection) => {
      const cookie = 'dsh-auth-fixture=secret'
      const peer = issuedPeer(connection)
      const authenticate = (request: ConnectionTrustRequest) => {
        const headers = request.headers
        const sent = headers instanceof Headers ? headers.get('cookie') : headers['cookie']
        return sent === cookie ? { peer } : undefined
      }
      const first = ctx.plugin({ inject: ['connection'], apply(owner: Context) { owner.connection.registerTrustedOrigin(ORIGIN, { authenticate }) } })
      const second = ctx.plugin({ inject: ['connection'], apply(owner: Context) { owner.connection.registerTrustedOrigin(ORIGIN, { authenticate }) } })
      try {
        await first.await(); await second.await()
        expect(peerOf(connection, { host: HOST, cookie })).toBe(peer)
        await first.dispose()
        expect(peer.signal.aborted).toBe(false)
        expect(peerOf(connection, { host: HOST, cookie })).toBe(peer)
        await second.dispose()
        // The provider retains ownership of the peer it issued; revocation withdraws the
        // grant, so the same credential no longer admits.
        expect(connection.allowsRemoteAuthorities).toBe(false)
        expect(connection.admit({ headers: { host: HOST, cookie } })).toEqual({ rejection: 403 })
      } finally { await first.dispose(); await second.dispose() }
    })
  })

  it('keeps the statically trusted authority on its configured fence', async () => {
    await withConnection(async (_ctx, connection) => {
      const cookie = 'dsh-auth-fixture=secret'
      // A `trustedHosts` entry admits the authority without a runtime registration; the
      // credential still needs an owner that issues the peer.
      const release = connection.registerTrustedOrigin(ORIGIN, {
        authenticate: (request: ConnectionTrustRequest) => {
          const headers = request.headers
          const sent = headers instanceof Headers ? headers.get('cookie') : headers['cookie']
          return sent === cookie ? { peer: issuedPeer(connection) } : undefined
        },
      })
      expect(connection.allowsRemoteAuthorities).toBe(true)
      expect(peerOf(connection, { host: HOST, cookie })).toBeDefined()
      expect(connection.admit({ headers: { host: HOST, cookie: 'dsh-auth-fixture=other' } })).toEqual({ rejection: 401 })
      await release()
    }, [HOST])
  })

  it('revokes existing origin scopes and awaits their cleanup without disposing local or other-origin browsers', async () => {
    await withConnection(async (_ctx, connection) => {
      const otherHost = 'another.example.ts.net'
      const login = 'dsh-auth-fixture=secret'
      const release = trustOrigin(connection, ORIGIN, login)
      const releaseOther = trustOrigin(connection, `https://${otherHost}`, login)
      const finish = Promise.withResolvers<undefined>()
      let released: Promise<void> | undefined
      try {
        const peer = peerOf(connection, { host: HOST, cookie: login })
        const other = peerOf(connection, { host: otherHost, cookie: login })
        expect(peer).not.toBe(connection.browserPeer)
        expect(peer).not.toBe(other)
        const entered = Promise.withResolvers<undefined>()
        let closed = false
        peer.ctx.effect(() => async () => { entered.resolve(undefined); await finish.promise; closed = true }, 'test: active transport')
        released = release()
        await entered.promise
        // The origin is unregistered now, so the authority is outside every fence.
        expect(connection.admit({ headers: { host: HOST, cookie: login } })).toEqual({ rejection: 403 })
        // The origin issued this peer, so revocation disposes it while the shared browser
        // peer and the other origin's peer stay live.
        expect(peer.signal.aborted).toBe(true)
        expect(closed).toBe(false)
        expect(connection.browserPeer.signal.aborted).toBe(false)
        expect(other.signal.aborted).toBe(false)
        finish.resolve(undefined)
        await released
        expect(closed).toBe(true)
      } finally {
        finish.resolve(undefined)
        await released
        await release()
        await releaseOther()
      }
    })
  })

  it('rejects noncanonical and non-HTTPS registration without granting access', async () => {
    await withConnection(async (_ctx, connection) => {
      for (const origin of ['not a URL', `http://${HOST}`, `${ORIGIN}/path`, `${ORIGIN}?q=1`, `${ORIGIN}#x`, `https://owner@${HOST}`, 'https://*.ts.net', `HTTPS://${HOST}`, `${ORIGIN}:443`, ` ${ORIGIN}`]) {
        expect(() => connection.registerTrustedOrigin(origin), origin).toThrow()
      }
      expect(connection.allowsRemoteAuthorities).toBe(false)
    })
  })
})
