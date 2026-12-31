# Contributing

Bug reports, ideas and pull requests are welcome.

- For a small fix, open a pull request.
- For a larger change, open an issue first, so that we agree on it before you spend time.
- For a security problem, follow [SECURITY.md](SECURITY.md) and do not open an issue.

## Set up

You need Node 22.18 or newer. There is nothing to install, because Hwyl has no dependencies.

```sh
git clone https://github.com/arasovic/hwyl && cd hwyl
npm test
```

To try your copy without touching your own chats, give it a folder of its own:

```sh
export HWYL_HOME=$(mktemp -d)
./bin/hwyl open
./bin/hwyl close
```

A change in `page/` shows when you reload the page. A change in `lib/` or `connectors/` needs `hwyl close` and `hwyl open`.

`npm link && hwyl setup` makes this folder your everyday Hwyl. It changes the settings of the agents you have. `hwyl setup --remove` takes that back.

## Check your change

| You changed | Run |
| --- | --- |
| anything | `npm test` |
| `connectors/<tool>`, or the tool has a new version | `HWYL_TEST_TOOLS=<tool> npm run test:real` |
| `connectors/claude` | `claude plugin test connectors/claude` and `./typecheck.sh` |
| `connectors/claude-card` | `claude plugin test connectors/claude-card` and `./typecheck.sh` |
| `page/` | look at it in a browser, in light and in dark, and add a picture to the pull request |
| `site/` | look at the whole show in a browser, in light and in dark, in a wide and in a narrow window |

`python3 -m http.server 4173 --directory site` serves the site on `http://localhost:4173`. The show plays by itself on the first visit, and later with "Watch it again", or with the first sentence in a narrow window. `?at=open`, `talk`, `test`, `ask` or `end` stops it at that moment.

`npm test` takes seconds, because small stand-ins play the agents. `npm run test:real` starts the agents that you have installed, with a made-up model and in a home folder of its own. It also opens a session of Pi, Codex, Antigravity and OpenCode and brings it into a chat. Neither uses your accounts or your limits. The Grok Build app is in neither, and of the other tools only Pi runs in its own window, so try a change for these by hand.

The Claude Code checks need Claude Code. CI runs them on Linux, and `npm test` on Linux and macOS. It does not run `npm run test:real`.

## Rules

- **No dependencies.** Hwyl runs on Node alone.
- **A test guards a promise to the user**, such as "nothing is pushed without a yes" or "no message is lost". Do not write one for each case. For a fix, add a line to a test that is there. Write a new one when nothing guards that promise yet, and none when the fault harms nobody.
- **Only the user approves.** A message from an agent never counts as an OK. A change to approvals, to the key of the page or to what a side chat may do always needs a test. A line in one that is there is enough.
- **The list of risky commands has two copies**, in `lib/risky.mjs` and `connectors/claude/hooks/register.tsx`. Change both, and add the command to `test/risky.test.mjs`.
- **Comments give the reason.** The code says what it does.
- **English everywhere**, in short sentences and common words.
- **Commit messages** start with `feat:`, `fix:`, `docs:`, `test:` or `chore:` and say what changes for the user.
- **Leave the version alone.** It changes with a release, see [docs/releasing.md](docs/releasing.md).

To connect another agent, read [docs/add-a-tool.md](docs/add-a-tool.md).

## Pull requests

Keep one change in each pull request. You can write it with an agent. Read and run the result before you send it, because you answer for it.

Your contribution is under the [MIT License](LICENSE), like the rest of Hwyl.
