/** Real Loader, frontend and Connection; only credentials and the external CLI are test-owned. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import * as FrontendStatic from '@deepseek-ai/dsh-host-frontend-static'
import * as Token from '@deepseek-ai/dsh-host-authentication-token'
import { BrowserAuth } from '@deepseek-ai/dsh-host-authentication-token/src/browser-auth.ts'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import type { CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import * as Tailscale from '../src/index.ts'
import * as Native from '../src/native.ts'

export async function boot(records = new Map<string, CredentialRecord>(), customDriver?: Native.TailscaleDriver, httpsPort = 8443) {
  const serve = vi.fn<Native.TailscaleDriver['serve']>()
  vi.spyOn(Native, 'createNativeDriver').mockReturnValue(customDriver ?? { resolve: async () => undefined, run: vi.fn(), serve })
  const root = await mkdtemp(join(tmpdir(), 'dsh-tailscale-loader-'))
  const ctx = new Context()
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    await ctx.fiber.dispose()
    // This fixture owns the exact private directory returned by mkdtemp.
    await rm(root, { recursive: true, force: true })
  })()
  onTestFinished(close)
  const file = join(root, 'cordis.yml')
  const index = join(root, 'index.html')
  await writeFile(index, '<html><head><title>Phone access</title></head><body>authenticated fixture<script>fetch("api/phone-probe").then(async r => { document.documentElement.dataset.apiStatus = String(r.status); if (r.ok) document.documentElement.dataset.peer = (await r.json()).peer; })</script></body></html>')
  await writeFile(file, [
    "- name: '@deepseek-ai/dsh-host-webserver'",
    "  config: {host: '127.0.0.1', port: 0}",
    "- name: '@deepseek-ai/dsh-client-connection'",
    "- name: '@deepseek-ai/dsh-host-authentication-token'",
    "- name: '@deepseek-ai/dsh-host-frontend-static'",
    `  config: {distIndex: ${JSON.stringify(index)}}`,
    "- name: '@deepseek-ai/dsh-client-tailscale'", `  config: {httpsPort: ${httpsPort}}`, '',
  ].join('\n'))
  ctx.baseUrl = `${pathToFileURL(root).href}/`
  ctx.provide('credentials', {
    async modifyRecord(key: string, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
  } as CredentialProvider)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, object>([
    ['@deepseek-ai/dsh-host-webserver', WebServer],
    ['@deepseek-ai/dsh-client-connection', Connection],
    ['@deepseek-ai/dsh-host-authentication-token', Token],
    ['@deepseek-ai/dsh-host-frontend-static', FrontendStatic],
    ['@deepseek-ai/dsh-client-tailscale', Tailscale],
  ])
  ctx.loader.internal = {
    version: 'v2', loadCache: new Map() as NonNullable<typeof ctx.loader.internal>['loadCache'],
    register() { throw new Error('fixture does not register ESM hooks') },
    getOrCreateModuleJob() { throw new Error('fixture does not create ESM jobs') },
    resolveSync() { throw new Error('fixture does not resolve ESM modules') },
    load() { throw new Error('fixture does not load ESM sources') },
    async import(specifier: string) {
      const module = modules.get(specifier)
      if (module === undefined) throw new Error(`unexpected test import: ${specifier}`)
      return module
    },
  }
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(file).href } })
  await ctx.loader.await()
  expect([...ctx.loader.entries()].filter(row => row.fiber === undefined && !row.disabled)).toEqual([])
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/phone-probe', handler: (req, res) => {
    const admitted = ctx.connection.admit(req)
    res.writeHead('rejection' in admitted ? admitted.rejection : 200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify('rejection' in admitted ? {} : { peer: admitted.peer.id }))
  } }))
  const base = ctx.webServer.getOrigin()
  const auth = await BrowserAuth.create(ctx[Context.root], ctx.credentials, 30)
  const login = await fetch(auth.authenticatedUrl(base), { redirect: 'manual' })
  expect(login.status).toBe(303)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  if (cookie === undefined) throw new Error('fixture missing cookie')
  const release = ctx.connection.registerTrustedOrigin('https://phone.example.ts.net:8443')
  return { ctx, base, cookie, serve, release, close, records }
}

export function readyDriver(httpsPort = 8443): Native.TailscaleDriver {
  let target: string | undefined
  return {
    resolve: async () => '/test/tailscale',
    run: async (_exe, args) => JSON.stringify(args[0] === 'status'
      ? { BackendState: 'Running', Self: { Online: true, DNSName: 'pc.example.ts.net.' } }
      : target === undefined ? {} : { Foreground: { test: {
        TCP: { [String(httpsPort)]: { HTTPS: true } },
        Web: { [`pc.example.ts.net:${httpsPort}`]: { Handlers: { '/': { Proxy: target } } } },
      } } }),
    serve: (_exe, args) => {
      target = args[2]
      const finished = Promise.withResolvers<undefined>()
      return { done: finished.promise, stop: async () => { target = undefined; finished.resolve(undefined); await finished.promise } }
    },
  }
}

export function privateRequest(base: string, link: string, headers: Record<string, string> = {}, method = 'GET') {
  const url = new URL(link)
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest(`${base}${url.pathname}${url.search}`, { method, headers: { host: url.host, ...headers } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => { resolve({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }) })
    })
    req.on('error', reject)
    req.end()
  })
}

export async function startPrivate(app: { base: string; cookie: string }): Promise<string> {
  const res = await fetch(`${app.base}/tailscale/start`, {
    method: 'POST', headers: { cookie: app.cookie, 'content-type': 'application/json' }, body: '{}',
  })
  const value: unknown = await res.json()
  expect(value).toMatchObject({ state: 'running' })
  if (typeof value !== 'object' || value === null || !('url' in value) || typeof value.url !== 'string') {
    throw new Error('missing fixture login URL')
  }
  return value.url
}
