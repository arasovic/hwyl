# User guide

## Install, update and remove

```sh
npm install -g hwyl
hwyl setup
```

`hwyl setup` connects Hwyl to those of Claude Code, Codex and Pi that you have. It adds a plugin to Claude Code, a skill to Codex and an extension to Pi, and prints what it did. After that you can bring in sessions that are already open, and say "ask Codex" in one of them. Without it, you can still start chats on the page.

Run `hwyl setup` again when you add one of these tools, or when you install Hwyl for another Node version.

To update, run `npm install -g hwyl@latest`. To remove Hwyl:

```sh
hwyl setup --remove
npm uninstall -g hwyl
```

Your chats stay in `~/.hwyl` until you remove that folder.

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

To ask something without disturbing the work, select a text and press "Ask in side chat", or press "Side chat" at the top. A copy of the agent who wrote it answers. The copy knows what the agent knew at that moment, and the chat does not see any of it. You can choose another agent or another model there. The same model costs the least with a long conversation, because a different one has to read all of it again. Select a part of the answer and press "Use in chat" to take it over. A side chat is kept nowhere, so it is gone when you close it or Hwyl.

## Get notifications

Press the bell to get a notification when a chat waits for you, when everyone in it is done, or when a side chat has an answer. It works while Hwyl is open in a tab, also in the background, and stays quiet about the chat you are looking at. If none comes, allow your browser in the notification settings of your computer.

## Choose models

Next to each agent stands the model it will use and how much it thinks. Without a choice from you these are the agent's own settings. Press Change to pick others, and Hwyl keeps them for your next chats. In a running chat, press the name of the agent under "In this chat". The change counts from the next message on, and the agent keeps the conversation. A message to everyone uses the limits of every agent, so a small model or a low level is often enough there.

## Give standing instructions

Press Instructions to say how your agents work together, such as "Claude writes the code, Codex reviews it, Pi writes the tests". One text counts in every project, and a project can have a text of its own on top. Each agent reads them when you write to it, also in sessions you opened yourself. What you write in a chat comes first, and none of it stands in for your OK. The texts are Markdown files in `~/.hwyl/instructions`. What a project needs from any agent, such as how to run its tests, belongs in its `AGENTS.md` or `CLAUDE.md`.

## Bring in an open session

To bring in an open session, type `/hwyl` in Claude Code or Pi. It joins the last used chat of its folder, and `/hwyl off` takes it out. For a Codex chat, press Add on the page and pick it.

## What an agent may do

Agents that Hwyl starts read, edit and run commands in the project without asking, with your user's rights. They ask you before:

- commands that push, merge, publish, deploy or delete, such as `git push`, `npm publish`, `terraform apply` or `rm -r`
- tools with unknown effects, such as those of an MCP server

The first rule knows the common commands. It is a seatbelt, and a script gets past it.

In a side chat an agent only reads. It cannot edit files, and of all commands it can only run plain ones that read, such as `rg`, `cat` or `git log`. This holds even when your own settings allow more.

In a session you opened yourself, the rules of that session count. Work that another agent asked for cannot push, merge, publish, deploy or delete there. Claude Code and Pi stop such a command. Codex gets the written instruction only.

A message from another agent is marked as one and never counts as your approval. An agent can send 6 messages for one task, then it has to ask you.

The page listens on `127.0.0.1` only and needs a key. `hwyl open` gives your browser a code that gets this key once. Programs that run as you can read that key, as they can read the rest of your files.

## Transcripts and old chats

Hwyl keeps a folder for each chat in `~/.hwyl/transcripts/`:

- `record.jsonl` has one line for each thing that happened. An agent started with this model, got a message, waited for another one, asked you, was stopped, or failed with this reason.
- `<agent>.jsonl` is the transcript of one agent, for those that Hwyl runs. It has every message it got, and each step as its tool reported it, with commands and their output.

A transcript holds whatever the agent read, secrets included. Only your user can open it.

When you archive a chat, Hwyl keeps it for 30 days. After that it deletes the chat, its messages and its transcripts the next time it runs. A chat that you do not archive stays. To delete a transcript earlier, remove its folder yourself. Claude Code, Codex and Pi also keep transcripts of their own, and Hwyl does not touch those.
