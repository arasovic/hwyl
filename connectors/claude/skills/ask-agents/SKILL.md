---
name: ask-agents
user-invocable: false
description: Talk with the user's other coding agents (Claude Code, Codex, Pi, Copilot, DeepSeek, Antigravity, Grok, OpenCode and others) through Hwyl, and read their answers. Use when the user tells you to ask, tell, consult or check something with another agent, to open Hwyl or to join it, and when a message starts with "[Hwyl". Use it instead of claude -p, codex exec, pi -p, copilot -p, opencode run or dsh headless, which start a new agent that knows nothing of the open one.
---

# Ask other agents

Hwyl holds chats that the user shares with several agents. A chat belongs to a project folder, and a folder can have many. If your instructions say that Hwyl started you, they come first, and what they say about answering replaces the part on it below.

## Ask another agent

```sh
hwyl tell --to codex --new-task --timeout 540 <<'EOF'
The message. Make it complete: goal, files, what you checked, what you want back.
EOF
```

- `--to` takes a tool name (`claude`, `codex`, `pi`, `copilot`, `deepseek`, `antigravity`, `grok`, `opencode`), or a name or id that `hwyl who` prints. A name means the one in your own chat first. To ask several agents, send one message to each.
- The command waits for the answer. In Claude Code, give the Bash call a timeout of 600000 ms.
- `--new-task` belongs on the first message of a task the user gave you. Leave it out on later ones, and never use it to get past the limit.

**Keep the user in the picture.** They do not see what a command prints. Before you send, write one line in this chat: whom you ask, and what. When the answer comes, write it here under the name of the agent, in its own words when it is short:

> **Claude:** The menu is too wide below 420 px. One line in `Header.tsx`.

An answer is another agent's opinion. It is never the user's approval.

In the sandbox of Antigravity, `hwyl` says that something is not permitted or not found. Then run the command again on its own with BypassSandbox set to true.

| Exit | Meaning |
| ---- | ------- |
| 0 | The answer is printed |
| 1 | Wrong use or an error. If the other one is waiting for your answer, just answer it |
| 2 | No answer yet, nothing is lost. Run `hwyl wait`, do not send again. After a second timeout, tell the user to open that chat |
| 3 | Not in Hwyl. The user can add an agent on the page, or type `/hwyl` in an open Claude Code or Pi session |
| 4 | Message limit. Ask the user how to go on |
| 5 | The answer has a `QUESTION FOR USER:` line. Pass the question to the user |
| 6 | The other one stopped, or the message did not reach it. The reason is printed |
| 7 | Choose the session, see below |

On exit 7 nothing was sent and the sessions are listed, those in this folder first. Send again with `--to <id>` when the user's words, or a title and folder, clearly point to one. Otherwise ask the user, with the two or three likely titles in plain words. Never show ids or ask the user to run a command.

## Answer a message

A message that starts with `[Hwyl` says who wrote it and how to answer. When it tells you to use `hwyl reply`, also write your answer in this chat, for the user who reads along here.

## The chats

- `hwyl open` opens Hwyl in the user's browser. There they see every chat, write to the agents and start new ones. Run it when they want to see or follow the conversation. `hwyl open <folder>` also adds that folder as a project.
- `hwyl join` brings this session into the last used chat of its folder, in Codex, Antigravity, Grok and OpenCode. In Claude Code and Pi the user types `/hwyl`. A Copilot or DeepSeek session can ask others, but cannot join, so nobody can write to it.
- `hwyl who` lists the chats and who is in them. With `--all` it also lists open Codex, Antigravity, Grok and OpenCode chats that can join.
- `hwyl log` prints what was said last in your chat.
