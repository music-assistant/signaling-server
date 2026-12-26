/**
 * Core test: drives SignalingCore with fake sockets. Checks which rate limit
 * budget a message counts against, and that a disconnect removes the socket
 * from every per-socket map. A socket that stays
 * in a map stays in memory, and the server sees tens of thousands of short
 * connections a day. Runs against the build in dist/, like the protocol test.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import type { SignalingCore as Core } from '../src/signaling-core.ts'

const ROOT = path.join(import.meta.dirname, '..')
const { SignalingCore } = (await import(
  pathToFileURL(path.join(ROOT, 'dist', 'signaling-core.js')).href
)) as typeof import('../src/signaling-core.ts')

type Msg = Record<string, unknown> & { type: string }

interface FakeSocket {
  ip: string
  sent: Msg[]
  closedWith?: { code: number; reason: string }
}

let core: Core<FakeSocket>
let nextIp = 0

function connect(ip = `192.0.2.${++nextIp}`): FakeSocket {
  const ws: FakeSocket = { ip, sent: [] }
  core.setClientIp(ws, ws.ip)
  return ws
}

function assertForgotten(): void {
  assert.equal(core.wsClientIp.size, 0, 'wsClientIp still holds a socket')
  assert.equal(core.wsMetadata.size, 0, 'wsMetadata still holds a socket')
  assert.equal(core.servers.size, 0, 'servers still holds a socket')
  assert.equal(core.clients.size, 0, 'clients still holds a socket')
  assert.equal(core.pendingClients.size, 0, 'pendingClients still holds a socket')
  assert.equal(
    core.sessionRateLimiter.getStats().trackedIps,
    0,
    'sessionRateLimiter still holds a session',
  )
}

function register(remoteId: string, ip?: string): FakeSocket {
  const server = connect(ip)
  core.handleMessage(server, { type: 'register-server', remoteId })
  assert.equal(server.sent.at(-1)?.type, 'registered')
  return server
}

function requestSession(
  server: FakeSocket,
  remoteId: string,
  ip?: string,
): { client: FakeSocket; sessionId: string } {
  const client = connect(ip)
  core.handleMessage(client, { type: 'connect-request', remoteId })
  assert.equal(server.sent.at(-1)?.type, 'client-connected')
  return { client, sessionId: server.sent.at(-1)?.sessionId as string }
}

function openSession(
  server: FakeSocket,
  remoteId: string,
  ip?: string,
): { client: FakeSocket; sessionId: string } {
  const session = requestSession(server, remoteId, ip)
  core.handleMessage(server, { type: 'session-ready', sessionId: session.sessionId })
  assert.equal(session.client.sent.at(-1)?.type, 'connected')
  return session
}

const RATE_LIMITED = /^Rate limited\. Try again in \d+ seconds\.$/

function countRateLimited(ws: FakeSocket): number {
  return ws.sent.filter((m) => RATE_LIMITED.test(String(m.error))).length
}

beforeEach(() => {
  // The core starts a 5-minute rate limiter cleanup interval; mock it so the
  // test process can exit.
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  core = new SignalingCore<FakeSocket>({
    send: (ws, message) => ws.sent.push(JSON.parse(message) as Msg),
    close: (ws, code, reason) => {
      ws.closedWith = { code, reason }
    },
    log: () => {},
  })
})

afterEach(() => {
  mock.timers.reset()
})

describe('SignalingCore disconnect cleanup', () => {
  it('forgets a socket that closes without sending anything', () => {
    const ws = connect()
    core.handleDisconnect(ws)
    assertForgotten()
  })

  it('forgets a client whose remote ID is not online', () => {
    const ws = connect()
    core.handleMessage(ws, { type: 'connect-request', remoteId: 'MA-MISSING-1' })
    assert.equal(ws.sent.at(-1)?.type, 'error')
    core.handleDisconnect(ws)
    assertForgotten()
  })

  it('forgets a server socket replaced by a reconnect', () => {
    const oldWs = connect()
    core.handleMessage(oldWs, { type: 'register-server', remoteId: 'MA-TEST-0001' })
    const newWs = connect()
    core.handleMessage(newWs, { type: 'register-server', remoteId: 'MA-TEST-0001' })
    assert.deepEqual(oldWs.closedWith, { code: 4000, reason: 'Replaced by new connection' })

    core.handleDisconnect(oldWs)
    assert.equal(core.servers.get('MA-TEST-0001')?.ws, newWs)
    core.handleDisconnect(newWs)
    assertForgotten()
  })

  it('forgets a registered server and its client session', () => {
    const server = connect()
    core.handleMessage(server, { type: 'register-server', remoteId: 'MA-TEST-0002' })
    const client = connect()
    core.handleMessage(client, { type: 'connect-request', remoteId: 'MA-TEST-0002' })
    const sessionId = server.sent.at(-1)?.sessionId as string
    core.handleMessage(server, { type: 'session-ready', sessionId, iceServers: [] })
    assert.equal(client.sent.at(-1)?.type, 'connected')

    core.handleDisconnect(client)
    core.handleDisconnect(server)
    assertForgotten()
  })

  it('handles the error-then-close double disconnect of a server', () => {
    const ws = connect()
    core.handleMessage(ws, { type: 'register-server', remoteId: 'MA-TEST-0003' })
    core.handleDisconnect(ws)
    core.handleDisconnect(ws)
    assertForgotten()
  })
})

describe('SignalingCore session owner', () => {
  const REMOTE_ID = 'MA-TEST-HOME'

  it('keeps another server out of an established session', () => {
    const server = register(REMOTE_ID)
    const { client, sessionId } = openSession(server, REMOTE_ID)
    const other = register('MA-TEST-OTHER')

    for (const type of ['answer', 'ice-candidate']) {
      const received = client.sent.length
      core.handleMessage(other, { type, sessionId, data: 'other' })
      assert.deepEqual(other.sent.at(-1), { type: 'error', error: 'Client not found' })
      assert.equal(client.sent.length, received)

      core.handleMessage(server, { type, sessionId, data: 'own' })
      assert.deepEqual(client.sent.at(-1), { type, sessionId, data: 'own' })
    }
  })

  it('keeps another server from accepting a session', () => {
    const server = register(REMOTE_ID)
    const { client, sessionId } = requestSession(server, REMOTE_ID)
    const other = register('MA-TEST-OTHER')

    core.handleMessage(other, { type: 'session-ready', sessionId, iceServers: [] })
    assert.deepEqual(other.sent.at(-1), { type: 'error', error: 'Client not found' })
    assert.equal(client.sent.length, 0)

    core.handleMessage(server, { type: 'session-ready', sessionId, iceServers: [] })
    assert.equal(client.sent.at(-1)?.type, 'connected')
    assert.equal(client.sent.at(-1)?.remoteId, REMOTE_ID)
  })
})

describe('SignalingCore rate limiting', () => {
  const HOME = '198.51.100.1'
  const REMOTE_ID = 'MA-TEST-HOME'

  it('relays ten full sessions of one IP within a minute', () => {
    const server = register(REMOTE_ID, HOME)
    for (let i = 0; i < 10; i++) {
      const { client, sessionId } = openSession(server, REMOTE_ID, HOME)
      core.handleMessage(client, { type: 'offer', data: i })
      core.handleMessage(server, { type: 'answer', sessionId, data: i })
      for (let n = 0; n < 23; n++) {
        const fromClient = n % 2 === 0
        core.handleMessage(fromClient ? client : server, {
          type: 'ice-candidate',
          ...(fromClient ? {} : { sessionId }),
          data: n,
        })
      }
      assert.equal(server.sent.filter((m) => m.sessionId === sessionId).length, 1 + 13)
      assert.equal(client.sent.length, 1 + 12)
      assert.equal(countRateLimited(client), 0)
    }
    assert.equal(countRateLimited(server), 0)
    assert.equal(core.getStats().rateLimiter.trackedIps, 1)
    assert.equal(core.getStats().rateLimiter.blockedIps, 0)
  })

  it('caps a flood in one session without affecting the IP or another session', () => {
    const server = register(REMOTE_ID, HOME)
    const flooded = openSession(server, REMOTE_ID, HOME)
    const other = openSession(server, REMOTE_ID, HOME)

    for (let i = 0; i < 150; i++) {
      core.handleMessage(flooded.client, { type: 'ice-candidate', data: i })
    }
    // The session-ready of the server took one of the 100.
    const relayed = server.sent.filter((m) => m.type === 'ice-candidate')
    assert.equal(relayed.length, 99)
    assert.equal(countRateLimited(flooded.client), 51)

    core.handleMessage(other.client, { type: 'offer', data: 'still works' })
    assert.deepEqual(server.sent.at(-1), {
      type: 'offer',
      data: 'still works',
      sessionId: other.sessionId,
    })
    core.handleMessage(server, { type: 'answer', sessionId: other.sessionId })
    assert.equal(other.client.sent.at(-1)?.type, 'answer')
    openSession(server, REMOTE_ID, HOME)
    assert.equal(core.getStats().rateLimiter.blockedIps, 0)
  })

  it('charges a made-up session ID to the IP', () => {
    const server = register(REMOTE_ID, HOME)
    for (let i = 0; i < 100; i++) {
      core.handleMessage(server, { type: 'ice-candidate', sessionId: `made-up-${i}` })
    }
    assert.equal(countRateLimited(server), 1)
    assert.equal(core.getStats().rateLimiter.blockedIps, 1)
    assert.equal(core.sessionRateLimiter.getStats().trackedIps, 0)
  })

  it('charges a relay message from an unregistered socket to its IP', () => {
    const server = register(REMOTE_ID)
    const { sessionId } = requestSession(server, REMOTE_ID)
    const stranger = connect(HOME)
    for (let i = 0; i < 101; i++) {
      core.handleMessage(stranger, { type: 'ice-candidate', sessionId })
    }
    assert.equal(countRateLimited(stranger), 1)
    assert.equal(core.getStats().rateLimiter.blockedIps, 1)
    assert.equal(core.sessionRateLimiter.getStats().trackedIps, 0)
  })

  for (const state of ['pending', 'established']) {
    it(`charges a server using the ${state} session of another server to its IP`, () => {
      const server = register(REMOTE_ID)
      const open = state === 'pending' ? requestSession : openSession
      const { sessionId } = open(server, REMOTE_ID)
      const tracked = core.sessionRateLimiter.getStats().trackedIps

      const intruder = register('MA-TEST-EVIL', HOME)
      for (let i = 0; i < 100; i++) {
        core.handleMessage(intruder, { type: 'ice-candidate', sessionId })
      }
      assert.equal(countRateLimited(intruder), 1)
      assert.equal(core.getStats().rateLimiter.blockedIps, 1)
      assert.equal(core.sessionRateLimiter.getStats().trackedIps, tracked)
    })
  }

  it('caps the connect requests of one IP and keeps its sessions working', () => {
    const server = register(REMOTE_ID, HOME)
    const { client, sessionId } = openSession(server, REMOTE_ID, HOME)

    const flood = connect(HOME)
    for (let i = 0; i < 110; i++) {
      core.handleMessage(flood, { type: 'connect-request', remoteId: REMOTE_ID })
    }
    // The registration and the first session took two of the 100.
    assert.equal(server.sent.filter((m) => m.type === 'client-connected').length, 1 + 98)
    assert.equal(countRateLimited(flood), 12)
    assert.equal(core.getStats().rateLimiter.blockedIps, 1)

    core.handleMessage(client, { type: 'offer' })
    assert.deepEqual(server.sent.at(-1), { type: 'offer', sessionId })
    core.handleMessage(server, { type: 'answer', sessionId })
    assert.deepEqual(client.sent.at(-1), { type: 'answer', sessionId })
  })

  for (const side of ['client', 'server']) {
    it(`keeps nothing of a session after its ${side} left`, () => {
      const server = register(REMOTE_ID, HOME)
      const pending = requestSession(server, REMOTE_ID, HOME)
      const flooded = openSession(server, REMOTE_ID, HOME)
      core.handleMessage(pending.client, { type: 'offer' })
      for (let i = 0; i < 150; i++) {
        core.handleMessage(flooded.client, { type: 'ice-candidate' })
      }
      assert.equal(core.sessionRateLimiter.getStats().trackedIps, 2)

      const leaving = side === 'client' ? [pending.client, flooded.client] : [server]
      leaving.forEach((ws) => core.handleDisconnect(ws))
      assert.equal(core.sessionRateLimiter.getStats().trackedIps, 0)

      // Late messages of the side that stayed do not bring the record back.
      core.handleMessage(flooded.client, { type: 'ice-candidate' })
      core.handleMessage(server, { type: 'ice-candidate', sessionId: flooded.sessionId })
      assert.equal(core.sessionRateLimiter.getStats().trackedIps, 0)

      for (const ws of [pending.client, flooded.client, server]) core.handleDisconnect(ws)
      assertForgotten()
    })
  }
})
