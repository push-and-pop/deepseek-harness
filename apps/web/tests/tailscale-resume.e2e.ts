/** Device grants survive browser/Host restart; HTTPS and redirects use real browser networking. */
import { createServer } from 'node:https'
import { request as httpRequest, createServer as createHttpServer } from 'node:http'
import { connect, type Socket } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { boot, readyDriver, startPrivate } from '../../../packages/client/tailscale/tests/loader.fixture.host.ts'
import { materializeTlsFixture } from '../../../packages/host/webserver/tests/tls-fixture.ts'

afterEach(() => { vi.restoreAllMocks() })

async function privateProxy(base: () => string, events: string[]): Promise<{ port: number; proxy: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-device-browser-'))
  onTestFinished(async () => {
    // Exact private directory allocated by this fixture, never a user path.
    await rm(root, { recursive: true, force: true })
  })
  const tls = await materializeTlsFixture(root)
  const server = createServer({ key: await readFile(tls.keyFile), cert: await readFile(tls.certFile) }, (req, res) => {
    const incoming = new URL(req.url ?? '/', 'http://fixture.invalid')
    if (events.length < 20) events.push(`${req.method} ${incoming.pathname}`)
    const target = new URL(base())
    target.pathname = incoming.pathname
    target.search = incoming.search
    const upstream = httpRequest(target, { method: req.method, headers: req.headers }, (response) => {
      if (events.length < 20) events.push(`status ${response.statusCode}`)
      res.writeHead(response.statusCode ?? 502, response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })
  server.on('connection', () => { if (events.length < 20) events.push('tcp') })
  server.on('tlsClientError', (error) => { if (events.length < 20) events.push(`tls ${error.message}`) })
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => { server.close(error => error === undefined ? resolve() : reject(error)) })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing fixture HTTPS port')
  const port = address.port
  const sockets = new Set<Socket>()
  const tunnel = createHttpServer((_request, response) => { response.writeHead(405); response.end() })
  tunnel.on('connect', (request, socket, head) => {
    if (request.url !== `pc.example.ts.net:${port}`) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
    const upstream = connect(port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    sockets.add(upstream)
    upstream.on('close', () => { sockets.delete(upstream); socket.destroy() })
    upstream.on('error', () => { socket.destroy() })
    socket.on('error', () => { upstream.destroy() })
    socket.on('close', () => { upstream.destroy() })
  })
  tunnel.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
  })
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve, reject) => { tunnel.close(error => error === undefined ? resolve() : reject(error)) })
  })
  await new Promise<void>((resolve) => { tunnel.listen(0, '127.0.0.1', resolve) })
  const proxyAddress = tunnel.address()
  if (proxyAddress === null || typeof proxyAddress === 'string') throw new Error('missing fixture CONNECT port')
  return { port, proxy: `http://127.0.0.1:${proxyAddress.port}` }
}

it('keeps paired devices authorized across browser and Host restart and QR refresh, revoking only the selected device', async () => {
  let currentBase = 'http://127.0.0.1:1'
  const events: string[] = []
  const { port, proxy } = await privateProxy(() => currentBase, events)
  const first = await boot(undefined, readyDriver(port), port)
  currentBase = first.base
  const link = await startPrivate(first)
  const browser = await chromium.launch({ proxy: { server: proxy } })
  onTestFinished(() => browser.close())
  // The only TLS exception is this test-owned, self-signed localhost proxy.
  const a = await browser.newContext({ ignoreHTTPSErrors: true, isMobile: true, hasTouch: true, userAgent: 'iPhone Version/18 Safari/605' })
  const pageA = await a.newPage()
  const [probe, response] = await Promise.all([
    pageA.waitForRequest(request => new URL(request.url()).pathname === '/api/phone-probe'), pageA.goto(link),
  ]).catch((error: unknown) => { throw new Error(`HTTPS fixture: ${events.join('; ')}`, { cause: error }) })
  expect(response?.status()).toBe(200)
  expect(probe.headers()['referer'] ?? '').toBe('')
  await expect.poll(() => pageA.locator('html').getAttribute('data-api-status')).toBe('200')
  expect(new URL(pageA.url()).pathname).toBe('/')
  const homepage = pageA.url()
  const saved = await a.storageState()
  expect(saved.cookies).toHaveLength(1)
  expect(saved.cookies[0]).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Strict', path: '/' })
  const rotate = await fetch(`${first.base}/tailscale/rotate`, {
    method: 'POST', headers: { cookie: first.cookie, 'content-type': 'application/json' }, body: '{}',
  })
  const rotation = await rotate.json() as { url: string }
  expect(rotation.url).not.toBe(link)
  expect((await pageA.reload())?.status()).toBe(200)
  const b = await browser.newContext({ ignoreHTTPSErrors: true, isMobile: true, hasTouch: true, userAgent: 'Android Chrome/130' })
  const pageB = await b.newPage()
  expect((await pageB.goto(rotation.url))?.status()).toBe(200)
  await expect.poll(() => pageB.locator('html').getAttribute('data-api-status')).toBe('200')
  await a.close()
  await first.close()

  const restarted = await boot(first.records, readyDriver(port), port)
  currentBase = restarted.base
  const status = await fetch(`${restarted.base}/tailscale/status`, { headers: { cookie: restarted.cookie } })
  const state = await status.json() as { state: string; autoStart: boolean; devices: { id: string; name: string }[] }
  expect(state).toMatchObject({ state: 'running', autoStart: true })
  expect(state.devices).toHaveLength(2)
  const reopened = await browser.newContext({ ignoreHTTPSErrors: true, storageState: saved, isMobile: true, hasTouch: true })
  const restored = await reopened.newPage()
  expect((await restored.goto(homepage))?.status()).toBe(200)
  await expect.poll(() => restored.locator('html').getAttribute('data-api-status')).toBe('200')
  expect((await pageB.reload())?.status()).toBe(200)
  const deviceA = state.devices.find(device => device.name.startsWith('iPhone'))!
  expect((await fetch(`${restarted.base}/tailscale/revoke`, {
    method: 'POST', headers: { cookie: restarted.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ id: deviceA.id }),
  })).status).toBe(200)
  expect((await restored.reload())?.status()).toBe(401)
  expect((await restored.goto(link))?.status()).toBe(401)
  expect((await pageB.reload())?.status()).toBe(200)
  await b.clearCookies()
  expect((await pageB.reload())?.status()).toBe(401)
}, 60_000)
