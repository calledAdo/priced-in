import { ClientMsg, ServerMsg, type CallAction, type CallCard, type ServerMsg as ServerMessage, type VerdictSnapshot } from '@pricedin/shared'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'

const PORT = 8788
const paired = process.env.MOCK_PAIRED !== '0'
const httpServer = createServer((request, response) => {
  void handleHttp(request, response).catch((error: unknown) => {
    console.error(error)
    sendJson(response, 500, { error: 'Mock server failure' })
  })
})
const server = new WebSocketServer({ server: httpServer, path: '/ws' })

server.on('connection', (socket) => {
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (delayMs: number, action: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (socket.readyState === WebSocket.OPEN) action()
    }, delayMs)
    timers.add(timer)
  }
  const send = (message: ServerMessage): void => {
    socket.send(JSON.stringify(ServerMsg.parse(message)))
  }

  socket.on('message', (data, isBinary) => {
    if (isBinary) return
    let input: unknown
    try {
      input = JSON.parse(data.toString())
    } catch (error) {
      send({ type: 'error', code: 'BAD_JSON', message: error instanceof Error ? error.message : String(error) })
      return
    }
    const result = ClientMsg.safeParse(input)
    if (!result.success) {
      send({ type: 'error', code: 'BAD_MESSAGE', message: result.error.issues[0]?.message ?? 'Invalid client message' })
      return
    }
    const message = result.data
    switch (message.type) {
      case 'hello':
        send({
          type: 'welcome',
          paired,
          demo: false,
          presets: [
            { presetId: 'fed-demo', label: 'Fed press conference', mode: 'replay' },
            { presetId: 'derby-demo', label: 'Arsenal vs Spurs', mode: 'replay' },
          ],
        })
        break
      case 'session.start':
        scriptSession(send, later, message.topic ?? presetTopic(message.presetId))
        break
      case 'call.act':
        send({
          type: 'call.receipt',
          callId: message.callId,
          idempotencyKey: message.idempotencyKey,
          status: 'ok',
          detail: receiptDetail(message.action),
        })
        break
      case 'topic.audio.end':
        send({ type: 'topic.heard', text: 'Federal Reserve press conference' })
        break
      case 'session.stop':
        send({ type: 'session.state', sessionId: null, status: 'stopped', topic: null, candidateCount: 0 })
        break
      case 'ping':
        send({ type: 'pong', t: message.t })
        break
      case 'topic.audio.begin':
      case 'market.mute':
        break
    }
  })

  socket.on('close', () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  })
})

httpServer.listen(PORT, () => {
  console.log(`Priced In mock server listening on http://localhost:${PORT} (paired=${paired})`)
})

async function handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader('access-control-allow-origin', '*')
  response.setHeader('access-control-allow-headers', 'content-type')
  response.setHeader('access-control-allow-methods', 'POST, OPTIONS')
  if (request.method === 'OPTIONS') {
    response.writeHead(204)
    response.end()
    return
  }
  if (request.method !== 'POST' || request.url !== '/api/pair') {
    sendJson(response, 404, { error: 'Not found' })
    return
  }
  const value = await readJson(request)
  if (!value || typeof value !== 'object' || typeof (value as Record<string, unknown>).deviceToken !== 'string') {
    sendJson(response, 400, { error: 'deviceToken is required' })
    return
  }
  sendJson(response, 200, { code: '123456', expiresAt: Date.now() + 60_000 })
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Uint8Array[] = []
  for await (const chunk of request) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`Invalid request JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

function scriptSession(send: (message: ServerMessage) => void, later: (delayMs: number, action: () => void) => void, topic: string): void {
  const sessionId = `mock-${Date.now()}`
  send({ type: 'session.state', sessionId, status: 'preparing', topic, candidateCount: 3, detail: 'Loading demo markets…' })
  later(250, () => send({ type: 'session.state', sessionId, status: 'listening', topic, candidateCount: 3 }))
  later(500, () => send({ type: 'transcript', text: 'We are prepared to adjust the pace of runoff if needed.', isFinal: true }))

  const scripts = [
    {
      delay: 1_000,
      quote: 'prepared to adjust the pace of runoff',
      question: 'Fed cut in December?',
      event: 'Fed signals flexibility on runoff',
    },
    {
      delay: 5_000,
      quote: 'inflation has made further progress',
      question: 'US CPI below 3% this year?',
      event: 'Fed sees inflation progress',
    },
    {
      delay: 8_000,
      quote: 'the labor market is no longer overheated',
      question: 'US unemployment above 4.5%?',
      event: 'Fed describes a cooler labor market',
    },
  ] as const

  scripts.forEach((script, index) => {
    const callId = `mock-call-${index + 1}`
    later(script.delay - 150, () => send({ type: 'transcript', text: script.quote, isFinal: true }))
    later(script.delay, () => {
      const call = makeCall(callId, sessionId, script.quote, script.event, script.question)
      send({ type: 'call.new', call })
    })
    later(script.delay + 700, () => send({ type: 'call.update', callId, snapshot: snapshot('PARTLY', 42.2, 2.2, 1.47) }))
    later(script.delay + 1_500, () => send({ type: 'call.update', callId, snapshot: snapshot('PRICED_IN', 44.1, 4.1, 2.73) }))
  })
}

function makeCall(callId: string, sessionId: string, quote: string, event: string, question: string): CallCard {
  const saidAt = Date.now()
  return {
    callId,
    sessionId,
    saidAt,
    quote,
    event,
    expectedDirection: 'up',
    market: { marketId: `${callId}-market`, question, yesTokenId: `${callId}-yes` },
    windowEndsAt: saidAt + 60_000,
    snapshot: snapshot('UNPRICED', 41.2, 1.2, 0.8),
  }
}

function snapshot(verdict: VerdictSnapshot['verdict'], priceNow: number, movePts: number, z: number): VerdictSnapshot {
  return {
    verdict,
    priceAtQuote: 40,
    priceNow,
    movePts,
    noisePts: 1.5,
    z,
    spreadPts: 1,
    final: false,
  }
}

function presetTopic(presetId: string | undefined): string {
  return presetId === 'derby-demo' ? 'Arsenal vs Spurs' : 'Fed press conference'
}

function receiptDetail(action: CallAction): string {
  if (action === 'paper_yes') return 'paper YES $20 @ 41.2'
  if (action === 'paper_no') return 'paper NO $20 @ 58.8'
  if (action === 'log') return 'call logged'
  return 'call dismissed'
}
