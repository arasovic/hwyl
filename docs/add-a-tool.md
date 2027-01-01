# Add a tool

Hwyl comes with Claude Code, Codex, Pi, GitHub Copilot, DeepSeek Harness, Antigravity, Grok Build and OpenCode. This page is for developers who want to connect another agent. There are two ways, and a tool can have both.

## Hwyl starts it

Write `connectors/<tool>/run.mjs` and name the tool in `lib/tools.mjs`. When its commands find a session id in a variable, name that one in `lib/marks.mjs`. The file exports `isInstalled()`, `models()` and `run()`. Hwyl shows the id with a capital letter. For a name that needs more, give the entry a `name`.

```js
models({ cwd })
// resolves to { default: { model, effort }, models: [{ id, name, group, note, efforts }] }

run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent })
// resolves to { send(prompt), interrupt(), close(), exited }
```

- `cwd` is a folder that the user trusts. For `models()` it can also be their home folder.
- `default` is what the tool uses in that folder when nobody chooses. `efforts` are the levels of thinking a model takes, lowest first. `group` and `note` are optional. Ask the tool for all of this, a list in the code gets old.
- `model` and `effort` come from that answer, or are undefined. They must also count when a session is resumed.
- `session` is the id to resume, or undefined for a new one. Report the id with `onSession(id)` as soon as the tool can resume it.
- `isAside` is true for a side chat. Then run a copy of `session` and leave the session itself as it is, save nothing, and refuse whatever `lib/reading.mjs` does not know as reading. Refuse it when it is called, and keep the list of tools the same. With another list the model has to read the whole conversation again.
- `instructions` go into the system prompt, next to the user's own.
- `send` resolves to `{ status, text }`. `status` is `answer` with the final text, or `error` or `aborted` with the reason.
- `ask({ command } or { tool }, with title and detail)` resolves to true or false. Call it for every command in `lib/risky.mjs`, every tool with unknown effects, and every edit or command that changes a file which `isFree()` in `lib/inside.mjs` does not let pass. For an edit, `outsideQuestion()` in `lib/risky.mjs` makes the question, and for a command `changeQuestion()` in `lib/changed.mjs`. Their `folders` say where "Always allow" counts. Without them it counts for all that `tool` names, and without `tool` there is none. When the tool has a sandbox that asks too, its question about an edit takes the same `folders`, and the one about a command that changes such a file takes no `tool`, because out of the sandbox a command can do more than its words tell. `title` names the tool, and with `whereOf()` from `lib/risky.mjs` the folder of a command that does not run in that of the chat. `detail` shows all of the call. When that can be long, use `detailOf()`, which says how much it leaves out.
- Answer every request of the tool, also one that you cannot read, because the tool waits until it gets an answer. Ask the user or refuse. A new version of the tool can change what its requests look like.
- `onActivity(text)` says in a few words what the agent does now.
- `onEvent(message)` takes what the tool reports, for the transcript. Pass whole steps, and leave out the pieces of a text that is still being written.

The website shows every tool in `lib/tools.mjs`. Add yours to `site/agents.js`, with a color in `site/theme.css`. `npm test` says what is missing.

Two tests tell you whether it works:

- `test/promises.mjs` has what Hwyl promises about every agent. Write a small stand-in for the tool in `test/<tool>-run.test.mjs` and give it to `keepsPromises()`. Add a test of your own only for what no other tool does.
- `npm run test:real` tries the tool itself. Say in `test/real/tools.mjs` how it learns of the made-up model. Can the user bring an open session of it into Hwyl? Then say under `OPEN` in `test/real/real.test.mjs` how to open one.

## An open session joins

A connector runs inside the tool, or next to it. It reads and writes files in `~/.hwyl` (or `$HWYL_HOME`). An id is `<tool>-<session id>`, with a lowercase tool name. This way needs no code in Hwyl.

Write every file under another name first and rename it, so that nobody reads half a file. Folders have mode `700`, files `600`.

1. **Join.** Write `members/<id>.json`:
   `{ id, tool, session, title, cwd, joinedAt, beat }`. Times are milliseconds. Write it again with a new `beat` every few seconds. After 30 seconds without one the session counts as gone. Keep `joinedAt` as it was. `title` may be empty.
2. **Listen.** Look in `inbox/<id>/` about once a second. Take the `.json` file that sorts first, remove it, and give its `prompt` to the session as a new turn. Take one at a time. The next one waits until this one is answered.
   `{ id, isUser, prompt, reply }`. `isUser` is false when another agent wrote it.
3. **Answer.** When that turn ends, write `messages/<new id>.json`:
   `{ ...reply, id, at, status, text }`. The new id is the time in milliseconds, padded to 15 digits, a dash, and six random characters. `status` and `text` are the same as for `send` above.
4. **Leave.** Remove `members/<id>.json` when the session ends. Answer what is still in the inbox with `status: "error"`.
5. **Speak first.** The session talks to others with the `hwyl` command, which [its skill](../connectors/claude/skills/ask-agents/SKILL.md) explains to it. Set `HWYL_ME=<tool>:<session id>` for the commands it runs, unless `lib/marks.mjs` already knows the tool. While no browser shows Hwyl's page, the command sends nothing, unless your tool [asks the user itself](#a-joined-session-asks-the-user).

The part of a prompt after the line `--- Hwyl ---` is for the agent. When your tool lets you draw messages, hide it from the user.

A tool that takes messages from outside, as Codex does, needs no connector inside it. Give it a `push` in `lib/tools.mjs`.

## A joined session asks the user

A hook inside the tool can put a question on Hwyl's page before something runs, as `connectors/grok/joined.mjs`, `connectors/antigravity/joined.mjs` and the OpenCode plugin in `connectors/opencode/joined` do. They share `lib/gate.mjs`.

- Read `port` and `key` from `page.json` in Hwyl's folder, and send `POST /api/hook` to `127.0.0.1` with the key in the `authorization` header. Another program can have the port once Hwyl is closed. So first send `GET /api/proof?of=<random text>` without the key, and go on only when the answer is the HMAC-SHA256 of `<port> <random text>` with that key, in base64. `openPage()` in `lib/gate.mjs` does this.
- The body is `{ member, command, title, detail }` for a risky command, or `{ member, tool, title, detail }` for a tool with unknown effects. `member` is the id of the joined session.
- The request stays open until the user chooses, and answers `{ yes: true }` or `{ yes: false }`. Every command waits for the user, so first ask `isRisky()` in `lib/risky.mjs` whether it has to. A tool that the user allowed for good gets `true` at once.
- Any other status means that Hwyl cannot ask, for example when the session is in no open chat. When the connection ends while the question waits, the user did not say yes, so the call runs only if your tool then asks them itself. Close the request to take the question away.
- Give the hook a time limit in the tool that is longer than your own wait, and say no when your wait ends. Some tools let a call run when a hook fails or runs out of time.
- A tool whose sandbox cannot run Hwyl, or not write to its folder, lets the hook send the message. For the form that `isHwylMessage()` accepts, and nothing else, `send()` in `lib/gate.mjs` runs Hwyl itself and returns the command to put in place of the chat's own, which only prints what Hwyl said.
- The agent that gets a message works outside the sandbox of your tool, and often without a question. So when `isUnseen()` in `lib/gate.mjs` says that no browser shows Hwyl's page, let the tool ask the user before a message to another agent goes. The Pi extension in `connectors/pi/index.ts` is the shortest example. Then name your tool in `isAllowed()` in `bin/hwyl`, so that the message goes after their yes.
