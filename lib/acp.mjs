// Talks JSON-RPC with a child process over its pipes: in ACP, one message on each line, or as Copilot does, each message
// behind a header.
const DRAIN_MS = 500
const STDERR_CHARS = 2000

// How a message is written, and where the first one in the bytes starts and ends. Nothing while it is not whole.
const LINE = {
  pack: body => body + '\n',
  find(bytes) {
    const end = bytes.indexOf('\n')
    return end < 0 ? undefined : { start: 0, end, next: end + 1 }
  },
}
const HEADER = {
  pack: body => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  find(bytes) {
    const head = bytes.indexOf('\r\n\r\n')
    if (head < 0) return
    const start = head + 4
    const end = start + Number(/Content-Length: *(\d+)/i.exec(bytes.toString('latin1', 0, head))?.[1] ?? 0)
    return bytes.length < end ? undefined : { start, end, next: end }
  },
}

// onRequest returns the result of a request from the other side, or undefined when Hwyl does not know it.
export function connect(child, { name, hasHeaders, onRequest, onNotification }) {
  const { pack, find } = hasHeaders ? HEADER : LINE
  const requests = new Map()
  let lastId = 0
  let stderr = ''
  let bytes = Buffer.alloc(0)
  let gone

  const write = message => child.stdin.writable && child.stdin.write(pack(JSON.stringify({ jsonrpc: '2.0', ...message })))

  async function serve({ id, method, params }) {
    try {
      const result = await onRequest?.(method, params)
      write(result === undefined ? { id, error: { code: -32601, message: 'Hwyl does not support ' + method } } : { id, result })
    } catch (error) {
      write({ id, error: { code: -32603, message: error.message } })
    }
  }

  function receive(message) {
    if (message?.method) {
      if (message.id === undefined) onNotification?.(message.method, message.params)
      else serve(message)
      return
    }
    const request = requests.get(message?.id)
    if (!request) return
    requests.delete(message.id)
    const { error } = message
    if (error) request.reject(Object.assign(new Error(error.message), { code: error.code, data: error.data }))
    else request.resolve(message.result)
  }

  child.stdout.on('data', chunk => {
    bytes = Buffer.concat([bytes, chunk])
    for (let found; (found = find(bytes)); ) {
      // Only a whole message becomes text. A piece can end in the middle of a letter.
      const body = bytes.toString('utf8', found.start, found.end)
      bytes = bytes.subarray(found.next)
      try {
        receive(JSON.parse(body))
      } catch {
        // Not a message meant for us.
      }
    }
  })
  child.stderr.setEncoding('utf8').on('data', chunk => (stderr = (stderr + chunk).slice(-STDERR_CHARS)))
  child.stdin.on('error', () => {})

  // Resolves with the reason once the process is gone.
  const exited = new Promise(resolve => {
    const end = reason => {
      if (gone) return
      gone = reason || `${name} stopped: ` + (stderr.trim().slice(-500) || `exit code ${child.exitCode ?? child.signalCode}`)
      for (const request of requests.values()) request.reject(new Error(gone))
      requests.clear()
      child.stdout.destroy()
      child.stderr.destroy()
      resolve(gone)
    }
    child.on('error', error => end(`could not start ${name}: ${error.message}`))
    child.on('close', () => end())
    // A command left running can hold the pipes open after the process is gone.
    child.on('exit', () => setTimeout(end, DRAIN_MS).unref())
  })

  return {
    exited,
    gone: () => gone,
    end: () => child.stdin.end(),
    notify: (method, params) => write({ method, params }),
    request: (method, params) => new Promise((resolve, reject) => {
      if (gone) return reject(new Error(gone))
      requests.set(++lastId, { resolve, reject })
      write({ id: lastId, method, params })
    }),
  }
}
