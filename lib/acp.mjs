// Talks ACP with a child process: JSON-RPC over its pipes, one message on each line.
const DRAIN_MS = 500
const STDERR_CHARS = 2000

// onRequest returns the result of a request from the other side, or undefined when Hwyl does not know it.
export function connect(child, { name, onRequest, onNotification }) {
  const requests = new Map()
  let lastId = 0
  let stderr = ''
  let buffer = ''
  let gone

  const write = message => child.stdin.writable && child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')

  async function serve({ id, method, params }) {
    try {
      const result = await onRequest?.(method, params)
      write(result === undefined ? { id, error: { code: -32601, message: 'Hwyl does not support ' + method } } : { id, result })
    } catch (error) {
      write({ id, error: { code: -32603, message: error.message } })
    }
  }

  function receive(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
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

  child.stdout.setEncoding('utf8').on('data', chunk => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    lines.forEach(receive)
  })
  child.stderr.setEncoding('utf8').on('data', chunk => (stderr = (stderr + chunk).slice(-STDERR_CHARS)))
  child.stdin.on('error', () => {})

  // Resolves with the reason once the process is gone.
  const exited = new Promise(resolve => {
    const end = reason => {
      if (gone) return
      gone = reason || `${name} stopped: ` + (stderr.trim().slice(-500) || 'no error output')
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
