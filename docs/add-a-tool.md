# Add a tool

Hwyl comes with Claude Code, Codex, Pi, GitHub Copilot, DeepSeek Harness, Antigravity and Grok Build. This page is for developers who want to connect another agent. There are two ways, and a tool can have both.

## Hwyl starts it

Write `connectors/<tool>/run.mjs` and name the tool in `lib/tools.mjs`. The file exports `isInstalled()`, `models()` and `run()`. Hwyl shows the id with a capital letter. For a name that needs more, give the entry a `name`.

```js
models({ cwd })
// resolves to { default: { model, effort }, models: [{ id, name, group, note, efforts }] }

run({ cwd, session, isAside, title, model, effort, instructions, env, ask, onSession, onActivity, onEvent })
// resolves to { send(prompt), interrupt(), close(), exited }
```

- `default` is what the tool uses in that folder when nobody chooses. `efforts` are the levels of thinking a model takes, lowest first. `group` and `note` are optional. Ask the tool for all of this, a list in the code gets old.
- `model` and `effort` come from that answer, or are undefined. They must also count when a session is resumed.
- `session` is the id to resume, or undefined for a new one. Report the id with `onSession(id)` as soon as the tool can resume it.
- `isAside` is true for a side chat. Then run a copy of `session` and leave the session itself as it is, save nothing, and refuse whatever `lib/reading.mjs` does not know as reading. Refuse it when it is called, and keep the list of tools the same. With another list the model has to read the whole conversation again.
- `instructions` go into the system prompt, next to the user's own.
- `send` resolves to `{ status, text }`. `status` is `answer` with the final text, or `error` or `aborted` with the reason.
- `ask({ command } or { tool }, with title and detail)` resolves to true or false. Call it for every command in `lib/risky.mjs` and every tool with unknown effects.
- `onActivity(text)` says in a few words what the agent does now.
- `onEvent(message)` takes what the tool reports, for the transcript. Pass whole steps, and leave out the pieces of a text that is still being written.

The website shows every tool in `lib/tools.mjs`. Add yours to `site/agents.js`, with a color in `site/theme.css`. `npm test` says what is missing.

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
5. **Speak first.** The session talks to others with the `hwyl` command, which [its skill](../connectors/claude/skills/ask-agents/SKILL.md) explains to it. Set `HWYL_ME=<tool>:<session id>` for the commands it runs, unless `bin/hwyl` already knows the tool.

The part of a prompt after the line `--- Hwyl ---` is for the agent. When your tool lets you draw messages, hide it from the user.

A tool that takes messages from outside, as Codex does, needs no connector inside it. Give it a `push` in `lib/tools.mjs`.
