# User guide

## Install, update and remove

```sh
npm install -g hwyl
hwyl setup
```

`hwyl setup` connects Hwyl to the agents that you have, and prints what it did. It adds a plugin to Claude Code, an extension to Pi, and a skill to Codex, Copilot, DeepSeek, Antigravity, Grok Build and OpenCode. Antigravity and the Grok Build app also get a hook, in `~/.gemini/config/hooks.json` and `~/.cursor/hooks.json`. OpenCode gets a plugin, in `~/.config/opencode/plugins`. See [What an agent may do](#what-an-agent-may-do). After that you can bring in sessions that are already open, and say "ask Codex" in one of them. Without it, you can still start chats on the page.

Run `hwyl setup` again when you add one of these tools, or when you install Hwyl for another Node version.

To update, run these. A session that is open in one of your agents sees the new version after a restart.

```sh
npm install -g hwyl@latest
hwyl setup
hwyl open
```

The page tells you when a newer version is out. For that, Hwyl asks npm when you open the page, and once a day while it stays open. The request says nothing about you or your chats, and npm sees your IP address as it does with `npm install`. To switch it off, run `hwyl close` and open Hwyl again with `NO_UPDATE_NOTIFIER=1` set. A copy from git does not ask.

To remove Hwyl:

```sh
hwyl setup --remove
npm uninstall -g hwyl
```

Your chats stay in `~/.hwyl` until you remove that folder.

## What works with each agent

| Agent | Hwyl starts it | An open session joins | Side chat |
| --- | --- | --- | --- |
| Claude Code | yes | yes | yes |
| Codex | yes | yes | yes |
| Pi | yes | yes | yes |
| GitHub Copilot | yes | no | yes |
| DeepSeek Harness | yes | no | yes |
| Antigravity, on macOS | yes | yes | yes |
| Grok Build, the `grok` command | yes | no | yes |
| Grok Build, the app on macOS | no | yes | no |
| OpenCode, version 2 | yes | yes | yes |

For Copilot, DeepSeek Harness and Antigravity the desktop app is enough, because Hwyl uses the engine that comes with it. The sessions that Hwyl starts do not show in the apps of Copilot and Antigravity.

To start Grok, Hwyl needs its command line tool: `npm install -g @xai-official/grok`. Sign in with `grok login`, or add models of your own to `~/.grok/config.toml`. The command also reads your Claude Code settings and hooks. Hwyl asks you before a risky command even when those settings allow everything.

For OpenCode, Hwyl needs the `opencode` command, version 2. Sign in with `opencode auth login`, or add models to your settings. The sessions that Hwyl starts use your settings, agents and plugins. Each one gets an OpenCode server of its own, which does not run your automations, and your background service is left alone.

## Start a chat

1. `hwyl open` opens Hwyl in your browser. `hwyl open .` also adds the folder you are in as a project.
2. Choose the project and the agents, and write what you want done.
3. Answer when one of them asks. What waits for you stands under "Needs you", and a yellow dot in the list shows which chat it is in.

What the agents say to each other is folded into one line, and so is the end of a long answer. Press the line to read it.

`hwyl close` stops Hwyl and the agents it runs. It also stops by itself ten minutes after you close the page, unless one of them still works. The next message goes on where they were.

## Choose who gets a message

What you type stays with its chat, so you can look at another one before you send it. A message goes to the agents marked under "To". A name in the text, such as `@codex`, marks that one.

## Quote a message

To answer one part of a message, select it and press Quote. A small box opens at the text for your comment, which you can leave empty. Each quote then stands as a card above the message box, with a number at its place in the chat. Press the card or the number to change the comment. When you send, every quote goes along with the name of who wrote it. A name inside a quote does not choose who gets the message.

## Ask in a side chat

To ask something without disturbing the work, select a text and press "Ask in side chat", or press "Side chat" at the top. A copy of the agent who wrote it answers. The copy knows what the agent knew at that moment, and the chat does not see any of it. Hwyl cannot copy a chat of the Grok Build app, so there a new Grok answers, which only knows what was said in the chat. You can choose another agent or another model there. The same model costs the least with a long conversation, because a different one has to read all of it again. Select a part of the answer and press "Use in chat" to take it over. A side chat is kept nowhere, so it is gone when you close it or Hwyl. If Hwyl is killed during one, the copy can stay in your computer's temporary folder, where only you can read it, until the computer empties that folder. The copy of an OpenCode agent goes when Hwyl next starts OpenCode.

## Get notifications

Press the bell to get a notification when a chat waits for you, when everyone in it is done, or when a side chat has an answer. It works while Hwyl is open in a tab, also in the background, and stays quiet about the chat you are looking at. If none comes, allow your browser in the notification settings of your computer.

## Choose models

Next to each agent stands the model it will use and how much it thinks. Without a choice from you these are the agent's own settings. Copilot has none when it is set to "Auto" and your GitHub account comes with no models, so choose one for it. Its list leaves out models from a provider that needs a key, because Hwyl does not read keys. Press Change to pick others, and Hwyl keeps them for your next chats. In a running chat, press the name of the agent under "In this chat". The change counts from the next message on, and the agent keeps the conversation. A message to everyone uses the limits of every agent, so a small model or a low level is often enough there.

## Give standing instructions

Press Instructions to say how your agents work together, such as "Claude writes the code, Codex reviews it, Pi writes the tests". One text counts in every project, and a project can have a text of its own on top. Each agent reads them when you write to it, also in sessions you opened yourself. What you write in a chat comes first, and none of it stands in for your OK. The texts are Markdown files in `~/.hwyl/instructions`. What a project needs from any agent, such as how to run its tests, belongs in its `AGENTS.md` or `CLAUDE.md`.

## Bring in an open session

To bring in an open session, type `/hwyl` in Claude Code or Pi. It joins the last used chat of its folder, and `/hwyl off` takes it out. For a chat in Codex, Antigravity, Grok Build or OpenCode, press Add on the page and pick it.

The apps of Antigravity and Grok Build must stay open for this, and the chat needs a project folder. Grok Build does not give Hwyl the title of every chat, so go by the time and the folder there. When you stop one of these chats in its app, or its limit is used up, no answer comes and Hwyl goes on waiting. In a Codex chat whose last answer you stopped, a message from Hwyl waits until you write there again.

For OpenCode, its background service must run. `opencode` starts it, so keep it on. Messages from Hwyl go to that service, also for a session that you opened with `opencode --standalone`. Run `opencode service restart` after `hwyl setup` and after an update of Hwyl, so that the service loads the plugin.

## What an agent may do

Agents that Hwyl starts read, edit and run commands in the project without asking, with your user's rights. They ask you before:

- commands that push, merge, publish, deploy or delete, such as `git push`, `npm publish`, `terraform apply` or `rm -r`
- `opencode api`, except with `GET`, because it can also answer what OpenCode asks you
- a change to a file outside the project, or to one in `.git`, which can make git run a program. This goes for edits, and for commands such as `cp a ../b` or `echo a > ../b`. Temporary files do not count. Neither do the plans that Claude Code, Copilot, Grok Build and Antigravity write for themselves, and the memory of Claude Code.
- tools with unknown effects, such as those of an MCP server, and tools that publish, such as `PublishPlugin` of Claude Code

When an agent works with a second folder, Always allow in `/path/to/b` ends the questions about files there, for that agent and until Hwyl closes. The folder is the repository of the file, or the file's own folder when it is in none. There is no such button for a file that can run programs, such as one in `.git`, nor for one directly in your home folder, or in a folder that holds the project and is no repository. DeepSeek can ask once more, because its sandbox asks too. And when a command that changes files there has to leave the sandbox of Antigravity or DeepSeek, you are asked each time, because out of the sandbox it can do more than its words tell.

These rules know the common commands. They are a seatbelt, and a script gets past them. So does a program that changes files by itself, such as git or npm. For a branch that matters, set up a rule on GitHub, or wherever your project is, that makes no exception for you. Agents push with your account.

Codex agents also ask before a command that only opens a shell, such as `bash`, because Hwyl does not see what they type into it.

Before the first agent or side chat starts in a folder, Hwyl asks whether you trust that folder. Nothing starts there before your yes. The settings of a project can name programs, such as hooks and MCP servers, and those start with the agent, so say yes only when you know who made the project. In their own windows, Claude Code and Codex ask the same. They do not when Hwyl starts them, and Codex then notes the folder as trusted.

Each folder counts for itself, also a worktree of a project that you trust. Your yes stays when the files in it change, for example when you check out a pull request, so read such a change first or open it in a folder of its own. Hwyl keeps the list in `~/.hwyl/trusted.json`. A folder with a chat from Hwyl 0.1.1 or older is in it from the start. When you take a folder out, its chats go on, and Hwyl asks before another agent starts there.

Antigravity, Grok Build and OpenCode agents also ask before they edit the settings in the project that they read, because those can name programs too: Antigravity about `.agents`, OpenCode about `.opencode` and `opencode.json`, and Grok Build about `.grok`, `.claude`, `.cursor` and `.mcp.json`. A file or folder that one of these only links to counts too.

What your OpenCode settings deny stays denied, also after your yes. What they would only ask about runs without a question, unless it is named above. When they ask about folders outside the project (`external_directory`), a command that works in such a folder and does more than read waits for your OK too. There too, Always allow counts only for the folder that it names.

The sandbox of Copilot is off for agents that Hwyl starts, also when your Copilot settings switch it on, because they could not talk to Hwyl from there.

In a side chat an agent only reads. It cannot edit files, and of all commands it can only run plain ones that read, such as `rg`, `cat` or `git log`. This holds even when your own settings allow more.

### In a session you opened yourself

There the rules of that session count. Work that another agent asked for cannot push, merge, publish, deploy or delete. Claude Code and Pi stop such a command. Codex gets the written instruction only. Antigravity, the Grok Build app and OpenCode ask you on the page.

A session can also give work to other agents. One that Hwyl started, such as Claude, edits files and runs commands with your user's rights, and asks you only [as above](#what-an-agent-may-do). While Hwyl's page is open in a browser, you see that there. While it is not, you are asked before a message to another agent goes:

- **Claude Code, OpenCode and Pi** ask you in every session, also in a mode that asks about nothing else. Only OpenCode's `--auto` says yes for you, and Claude Code's `dontAsk` mode says no. `claude -p`, `opencode run` and `pi -p` have nobody to ask, so from there no message goes. When Pi goes through a proxy, set `NO_PROXY=127.0.0.1`, or it asks you also while the page is open.
- **Antigravity and the Grok Build app** ask you in a chat that is in Hwyl. From their other chats no message goes.
- **All others**, such as Codex, Copilot and DeepSeek, cannot be made to ask. From there no message goes either, and the agent is told to ask you and then to open Hwyl. On a Mac it is enough that Codex runs the message outside its sandbox, because you or a rule of yours said yes there, or because you let Codex approve for you. That does not count when your settings give the sandbox network access.

As above, a script gets past this. So does an agent that another one starts in its shell, and one that takes another name with `HWYL_ME`. On a computer without a browser, open the page [through a forwarded port](#messages-and-the-page).

For Antigravity and the Grok Build app, `hwyl setup` adds a hook. In a chat that is in Hwyl, a risky command and every MCP tool then wait for your OK on the page. A question waits for up to 7 days, or 14 minutes in Grok Build, and then the answer is no. When Hwyl is closed, the app itself asks you about a risky command, and an MCP tool goes by the rules of the app, or does not run while the chat answers a message from Hwyl. Run `hwyl setup` again after an update of Hwyl. Your other chats go on as before.

The hook needs the Node that ran `hwyl setup`. When that Node is gone while a chat of the app is in Hwyl, the app asks you about every command in all of its chats, and the MCP tools of Grok Build do not run, until you run `hwyl setup` again. An update of Node with Homebrew does not need that.

Both apps may otherwise run a push without a question, so Hwyl sends nothing to their chats before the hook is there. They read it without a restart.

The sandboxes of both apps keep a chat from writing to Hwyl. So the hook sends the chat's answers and its messages to other agents, and by default the app does not ask you about those. When you stop a turn that waits for another agent, the answer may come only to the page. `hwyl log` then shows it to the chat.

The other agents do not work in that sandbox. So a chat can have done through them what its own sandbox stops.

- **Antigravity** reads its hooks when a turn starts. A chat that is busy with a turn from before `hwyl setup` takes no message until that turn is done. A mistake anywhere in `~/.gemini/config/hooks.json` switches off all hooks in it. Hwyl then sends nothing and names the file. By default the app asks you before other `hwyl` commands, and before all of them in a chat that is not in Hwyl yet, because they have to run outside the sandbox. A push has to as well, so the app can ask you once more after your yes on the page.
- **Grok Build** needs up to five seconds for the first message after `hwyl setup`. It takes no answer after 15 minutes, which is why a question ends before that. When you stop a turn in the app, its question stays on the page until then, and a yes does nothing. When Hwyl cannot find out which chat a helper works for, the app asks you about its risky commands, and its MCP tools do not run.
- **The sandbox of Grok Build** makes the app ask you before `hwyl join`, `hwyl wait` and `hwyl leave`, and before a message from a chat that is not in Hwyl, because they have to run outside it. A push has to as well, so the app can ask you once more after your yes on the page. In a mode that asks about every command, the question about a message that the hook sends comes after it has gone.
- **The hook in Grok Build** needs your shell to be sh, bash, zsh, dash or ksh. With another one, such as fish, `hwyl setup` does not add it and says so, and Hwyl sends nothing to chats of the app. The app ignores all of `~/.cursor/hooks.json` when something in it is wrong, such as a step it does not know, and Hwyl cannot see that. It leaves out these hooks in a chat with a second folder that holds your home folder, and when `~/.cursor` or the file in it is a link inside a folder of the chat. Hwyl sends nothing into such a chat, but what you ask it there yourself runs without a question from Hwyl.

For OpenCode, `hwyl setup` adds a plugin. In a session that is in Hwyl, and in its helpers, a risky command and every tool of an MCP server or a plugin wait for your OK on the page. While it answers a message from Hwyl, what your OpenCode settings would ask about waits there too, so that you do not have to watch OpenCode. Press Always allow here to stop such questions for that kind of call until Hwyl closes. What your settings deny stays denied. An answer to Hwyl runs without a question, and so does a message to another agent while the page is open. When Hwyl is closed, OpenCode itself asks you about a risky command. Its `--auto` mode answers its own questions for you, also the one about a message. The tools of a server or a plugin then go by the rules of OpenCode, or do not run while the session answers a message from Hwyl. When Hwyl closes while a question about such a command or tool waits, it does not run. What only your settings ask about is then asked in OpenCode. All else in your other sessions goes on as before.

### Messages and the page

A message from another agent is marked as one and never counts as your approval. An agent can send 6 messages for one task, then it has to ask you.

The page listens on `127.0.0.1` only and needs a key. `hwyl open` gives your browser a code that gets this key once. Before the page or a hook sends the key, Hwyl has to prove that it has it too, so a program that gets the port after Hwyl closed does not get the key. After Hwyl was closed, come back with `hwyl open` and not with the reload button. [SECURITY.md](../SECURITY.md) says why. If you reach Hwyl on another computer through a forwarded port, use the same port number on both sides, as in `ssh -L 4747:127.0.0.1:4747`. The page takes another number for a stranger. Programs that run as you can read that key, as they can read the rest of your files.

## Transcripts and old chats

Hwyl keeps a folder for each chat in `~/.hwyl/transcripts/`:

- `record.jsonl` has one line for each thing that happened. An agent started with this model, got a message, waited for another one, asked you, was stopped, or failed with this reason.
- `<agent>.jsonl` is the transcript of one agent, for those that Hwyl runs. It has every message it got, and each step as its tool reported it, with commands and their output.

A transcript holds whatever the agent read, secrets included. Only your user can open it.

When you archive a chat, Hwyl keeps it for 30 days. After that it deletes the chat, its messages and its transcripts the next time it runs. A chat that you do not archive stays. To delete a transcript earlier, remove its folder yourself. The agents also keep transcripts of their own, and Hwyl does not touch those. Those of the Antigravity sessions that Hwyl starts are in `~/.hwyl/antigravity`.
