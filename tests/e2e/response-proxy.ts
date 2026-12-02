import { createServer, request as send, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

type Upload = { id: string; name: string; caption: string; bytes: Buffer }

async function collect(message: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of message) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

export async function responseProxy(upstream: URL) {
  const sent: Upload[] = []
  const committed: Array<{ id: string; status: number }> = []
  const errors: unknown[] = []

  function forward(incoming: IncomingMessage, response: ServerResponse) {
    const headers = { ...incoming.headers, connection: 'close' }
    const options = { method: incoming.method, headers }
    const url = new URL(incoming.url ?? '/', upstream)

    if (incoming.method !== 'POST' || !/^\/api\/groups\/[^/]+\/posts$/.test(url.pathname)) {
      const request = send(url, options, result => {
        response.writeHead(result.statusCode ?? 502, result.headers)
        result.pipe(response)
      })
      request.on('error', fail(response))
      incoming.pipe(request)
      return
    }

    async function forwardPhoto() {
      const bytes = await collect(incoming)
      const form = await new Response(new Uint8Array(bytes), {
        headers: { 'Content-Type': headers['content-type'] ?? '' },
      }).formData()
      const file = form.get('photo') as File
      sent.push({
        id: form.get('requestId') as string,
        caption: form.get('caption') as string,
        name: file.name,
        bytes: Buffer.from(await file.arrayBuffer()),
      })
      if (sent.length === 2) {
        response.writeHead(503, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ code: 'write_failed' }))
        return
      }
      const disconnect = sent.length === 1
      const request = send(url, {
        ...options,
        headers: { ...headers, 'accept-encoding': 'identity' },
      }, async result => {
        try {
          const body = await collect(result)
          const status = result.statusCode ?? 502
          const { post } = JSON.parse(body.toString()) as { post?: { id: string } }
          if (post) committed.push({ id: post.id, status })
          if (disconnect && status === 201) response.destroy()
          else {
            response.writeHead(status, result.headers)
            response.end(body)
          }
        } catch (error) {
          fail(response)(error)
        }
      })
      request.on('error', fail(response))
      request.end(bytes)
    }
    void forwardPhoto().catch(fail(response))
  }

  function fail(response: ServerResponse) {
    return (error: unknown) => {
      errors.push(error)
      response.destroy()
    }
  }

  const server = createServer(forward).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${port}`,
    sent, committed, errors,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}
