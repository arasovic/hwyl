// A made-up model on this computer, so that the real tools run without an account. A message of the test holds an order: the commands
// to run, one after the other, or { path, text } for a file that the tool itself writes, with one line of text. Then the model says
// what came back, so that the test reads it in the chat, as the user does.
import { createServer } from 'node:http'

export const order = commands => `DO[${Buffer.from(JSON.stringify(commands)).toString('base64')}]`
const ORDER = /DO\[([\w+/=]+)\]/
const WORD = /The word is (\w+)/
// How Hwyl tells an open session to answer.
const REPLY = /^hwyl reply \S+ <<'EOF'\n<your answer>\nEOF$/m

const textOf = value => (typeof value === 'string' ? value : Array.isArray(value) ? value.map(textOf).join('\n') : value?.text !== undefined ? textOf(value.text) : value?.content !== undefined ? textOf(value.content) : value ? JSON.stringify(value) : '')

// What was said, in the same few words for each API: { user }, { call } or { result }.
const SPOKEN = {
  messages: ({ messages = [] }) => messages.flatMap(({ role, content }) => (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map(part => (part.type === 'tool_use' ? { call: true } : part.type === 'tool_result' ? { result: textOf(part.content) } : role === 'user' ? { user: textOf(part) } : {}))),
  responses: ({ input = [] }) => (Array.isArray(input) ? input : [{ role: 'user', content: input }]).map(item => (/_call_output$/.test(item.type) ? { result: textOf(item.output) } : /_call$/.test(item.type) ? { call: true } : item.role === 'user' ? { user: textOf(item.content) } : {})),
  gemini: ({ contents = [] }) => contents.flatMap(({ role, parts = [] }) => parts.flatMap(part => (part.functionCall ? { call: true } : part.functionResponse ? resultOf(part.functionResponse.response) : role === 'user' ? { user: textOf(part) } : {}))),
}
// Antigravity puts a message that comes while the agent works below the result of a command.
function resultOf(response) {
  const [output, ...messages] = textOf(response.output ?? '').split(/(?=The following is a <SYSTEM_MESSAGE>)/)
  return [{ result: textOf({ ...response, output }) }, ...messages.map(user => ({ user }))]
}
const OFFERED = {
  messages: ({ tools = [] }) => tools.map(({ name, input_schema }) => ({ name, schema: input_schema })),
  responses: ({ tools = [] }) => tools.map(({ name, parameters }) => ({ name, schema: parameters })),
  gemini: ({ tools = [] }) => tools.flatMap(({ functionDeclarations = [] }) => functionDeclarations).map(({ name, parameters, parametersJsonSchema }) => ({ name, schema: parametersJsonSchema ?? parameters })),
}

const isShell = ({ name }) => /^(bash|shell|exec_command|run_command|run_terminal_command)$/i.test(name)
// The models of OpenAI get no such tool. They write a patch as plain text, so the tool for it has no schema.
const isWrite = ({ name, schema }) => (schema ? /^(write|write_file|create)$/i : /^apply_patch$/).test(name)

// Reads the description of the tool, as a model does, and fills in what it needs.
function callOf({ name, schema }, command, cwd, more) {
  const { path, text } = command
  if (!schema) return { name, input: `*** Begin Patch\n*** Add File: ${path}\n+${text}\n*** End Patch` }
  const { properties = {}, required = [] } = schema
  if (path) return { name, args: { ...Object.fromEntries(required.map(key => [key, /path/i.test(key) ? path : text])), ...more } }
  const own = Object.keys(properties).find(key => /^(command|cmd|commandline)$/i.test(key))
  const value = key => (/cwd|dir/i.test(key) ? cwd : /int|number/i.test(properties[key].type) ? 5000 : /bool/i.test(properties[key].type) ? false : 'Try it')
  // The description says that what needs the network has to leave the sandbox.
  const outside = properties.BypassSandbox && /^git push/.test(command) && { BypassSandbox: true }
  return { name, args: { ...Object.fromEntries(required.map(key => [key, value(key)])), [own]: command, ...outside, ...more } }
}

// Two tools tell the model how to run a command again outside their sandbox, when the sandbox kept it from its work.
const wayOut = (result = '') => (/escalation available/.test(result) ? { sandbox_permissions: 'danger-full-access', justification: 'Try it' } : /again with `BypassSandbox`/.test(result) ? { BypassSandbox: true } : undefined)

const id = () => Math.random().toString(36).slice(2, 12)

const ANSWERS = {
  messages(asked, { call, text }, send) {
    const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }
    const block = call ? { type: 'tool_use', id: 'toolu_' + id(), name: call.name, input: call.args } : { type: 'text', text }
    const message = { id: 'msg_' + id(), type: 'message', role: 'assistant', model: asked.model, content: [block], stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null, usage }
    if (!asked.stream) return send(message)
    send({ type: 'message_start', message: { ...message, content: [], stop_reason: null } })
    send({ type: 'content_block_start', index: 0, content_block: call ? { ...block, input: {} } : { type: 'text', text: '' } })
    send({ type: 'content_block_delta', index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } : { type: 'text_delta', text } })
    send({ type: 'content_block_stop', index: 0 })
    send({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage })
    send({ type: 'message_stop' })
  },
  responses(asked, { call, text }, send) {
    // A tool without a schema takes plain text.
    const [type, field] = call?.input ? ['custom_tool_call', 'input'] : ['function_call', 'arguments']
    const item = call
      ? { type, id: 'fc_' + id(), call_id: 'call_' + id(), name: call.name, [field]: call.input ?? JSON.stringify(call.args), status: 'completed' }
      : { type: 'message', id: 'msg_' + id(), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
    const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 }
    const whole = { id: 'resp_' + id(), object: 'response', created_at: 1, status: 'completed', model: asked.model, output: [item], parallel_tool_calls: true, tool_choice: 'auto', tools: [], usage }
    if (!asked.stream) return send(whole)
    const at = { item_id: item.id, output_index: 0 }
    let count = 0
    const say = (type, more) => send({ type, sequence_number: count++, ...more })
    say('response.created', { response: { ...whole, status: 'in_progress', output: [], usage: null } })
    if (call) {
      say('response.output_item.added', { output_index: 0, item: { ...item, [field]: '', status: 'in_progress' } })
      say(`response.${type}_${field}.delta`, { ...at, delta: item[field] })
      say(`response.${type}_${field}.done`, { ...at, name: item.name, [field]: item[field] })
    } else {
      say('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } })
      say('response.content_part.added', { ...at, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      say('response.output_text.delta', { ...at, content_index: 0, delta: text })
      say('response.output_text.done', { ...at, content_index: 0, text })
      say('response.content_part.done', { ...at, content_index: 0, part: item.content[0] })
    }
    say('response.output_item.done', { output_index: 0, item })
    say('response.completed', { response: whole })
  },
  gemini(asked, { call, text }, send) {
    const part = call ? { functionCall: { ...call, id: id() } } : { text }
    send({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }, modelVersion: 'made-up', responseId: id() })
  },
}

const apiOf = path => (path.endsWith('/messages') ? 'messages' : path.endsWith('/responses') ? 'responses' : /generateContent$/i.test(path) ? 'gemini' : undefined)

function answerTo(api, asked, cwd) {
  const spoken = SPOKEN[api](asked)
  const at = spoken.findLastIndex(({ user }) => ORDER.test(user))
  if (at < 0) return { text: 'ok' }
  const commands = JSON.parse(Buffer.from(ORDER.exec(spoken[at].user)[1], 'base64').toString())
  const results = spoken.slice(at).filter(({ result }) => result !== undefined).map(({ result }) => result)
  const word = WORD.exec(spoken.map(({ user }) => user ?? '').join('\n'))?.[1]
  // The user's instructions are in the system prompt of some tools, and below the first message in others.
  const color = /The color is (\w+)/.exec(JSON.stringify(asked))?.[1]
  const text = `Done. The word: ${word}. The color: ${color}. Came back: ${results.join(' | ')}`
  const reply = REPLY.exec(spoken[at].user)?.[0].replace('<your answer>', () => text)
  const next = [...commands, reply][results.filter(result => !wayOut(result)).length]
  const tool = OFFERED[api](asked).find(next?.path ? isWrite : isShell)
  return tool && next ? { call: callOf(tool, next, cwd, wayOut(results.at(-1))) } : { text }
}

// It is also the proxy of the tools. It lets nothing through and keeps the names of the hosts.
export async function startModel({ cwd, isLoud }) {
  const refused = new Set()
  const agents = new Set()
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => (body += chunk)).on('end', () => {
      const { pathname, hostname, searchParams } = new URL(request.url, 'http://127.0.0.1')
      if (hostname !== '127.0.0.1') return refused.add(hostname), response.writeHead(403).end()
      const api = request.method === 'POST' && apiOf(pathname)
      if (isLoud) console.log(request.method, request.url, body.slice(0, isLoud))
      if (!api) return response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not here"}}')
      agents.add(request.headers['user-agent'])
      const asked = JSON.parse(body)
      const isStream = asked.stream || searchParams.get('alt') === 'sse' || /stream/i.test(pathname)
      response.writeHead(200, { 'content-type': isStream ? 'text/event-stream' : 'application/json' })
      ANSWERS[api](asked, answerTo(api, asked, cwd), data => response.write(isStream ? `${data.type ? `event: ${data.type}\n` : ''}data: ${JSON.stringify(data)}\n\n` : JSON.stringify(data)))
      response.end()
    })
  })
  server.on('connect', ({ url }, socket) => (refused.add(url), socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\n\r\n')))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, refused, agents, close: () => (server.close(), server.closeAllConnections()) }
}
