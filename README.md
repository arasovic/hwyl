<h1><img src="https://raw.githubusercontent.com/arasovic/hwyl/main/page/icon.svg" width="40" alt="" align="top"> Hwyl</h1>

[![CI](https://github.com/arasovic/hwyl/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/arasovic/hwyl/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hwyl)](https://www.npmjs.com/package/hwyl)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**One chat for you and all your coding agents.** See it at work on [hwyl.dev](https://hwyl.dev).

Hwyl is a local app that brings your coding agents into one chat about your project. It works with Claude Code, Codex, Pi, GitHub Copilot, DeepSeek Harness, Antigravity, Grok Build and OpenCode. You write a task once. The agents work on it together, ask each other questions and review each other's changes. You follow all of it in one window.

<img src="https://raw.githubusercontent.com/arasovic/hwyl/main/docs/demo.gif" width="830" alt="One message goes to Claude, Codex and Pi. Claude fixes the bug, Codex finds a problem in the fix, Pi tests it, and Claude asks for an OK before it pushes the branch.">

## Features

- **Agents that work as a team.** One writes the fix, another reviews it, a third tests it. They talk to each other directly, so you no longer copy answers between windows.
- **Your approval for risky commands.** The agents ask you before they push, merge, publish, deploy or delete.
- **A model for each agent.** Use a large model where it counts and a small one for the rest.
- **Several chats in one project.** Each chat has its own agents and history. Agents know about the other chats in the folder and agree on who changes what.
- **Open sessions can join.** Bring in the session that already knows your problem, from Claude Code, Codex, Pi, Antigravity, Grok Build or OpenCode.
- **Side chats.** Ask a copy of an agent a quick question while the real one keeps working.
- **Your own setup.** Hwyl uses the agents, accounts and settings you already have. Its data stays in `~/.hwyl` on your computer.

## Quick start

```sh
npm install -g hwyl
hwyl setup
hwyl open
```

`hwyl setup` connects the agents you have installed, and `hwyl open` opens the app in your browser. Add a project, choose the agents and write what you want done.

You need Node 22.18 or newer and at least one of these agents. [The guide](docs/guide.md#what-works-with-each-agent) says what works with each. Hwyl is developed on macOS, and its tests also pass on Linux. Antigravity works on macOS only, and so do chats from the Grok Build app. Windows is untested.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/arasovic/hwyl/main/docs/chat-light.png">
  <img src="https://raw.githubusercontent.com/arasovic/hwyl/main/docs/chat-dark.png" alt="A chat with Claude, Codex and Pi. On the right Codex waits for an OK to push.">
</picture>

## Safety

Agents that Hwyl starts can read, edit and run commands in your project with your user's rights. They ask you before common commands that push, merge, publish, deploy or delete, before a change to a file outside the project, and before tools with unknown effects. This list is a seatbelt, and a script can get past it. The settings of a project can name programs that start with an agent, so Hwyl asks whether you trust a folder before the first agent starts there.

A message from another agent never counts as your approval. The app listens on `127.0.0.1` only and needs a key. [What an agent may do](docs/guide.md#what-an-agent-may-do) has the details.

## Documentation

- [User guide](docs/guide.md) explains quotes, side chats, models, instructions, open sessions, transcripts and how to remove Hwyl.
- [Add a tool](docs/add-a-tool.md) shows how to connect another agent.
- [Security policy](SECURITY.md) says how to report a vulnerability.

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to set up Hwyl, check a change and send it.

## License

[MIT](LICENSE). The fonts of the page, Instrument Sans and JetBrains Mono, are under the SIL Open Font License, which is next to them in `page/fonts`.

Hwyl is an independent project. It is not affiliated with the makers of the agents it works with.
