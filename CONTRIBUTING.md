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

`npm link && hwyl setup` makes this folder your everyday Hwyl. It changes the settings of your Claude Code, Codex and Pi. `hwyl setup --remove` takes that back.

## Check your change

| You changed | Run |
| --- | --- |
| anything | `npm test` |
| `connectors/claude` | `claude plugin test connectors/claude` and `./typecheck.sh` |
| `connectors/claude-card` | `claude plugin test connectors/claude-card` and `./typecheck.sh` |
| `page/` | look at it in a browser, in light and in dark, and add a picture to the pull request |
| `site/` | look at the whole show in a browser, in light and in dark, in a wide and in a narrow window |

`python3 -m http.server 4173 --directory site` serves the site on `http://localhost:4173`. The show plays by itself on the first visit, and later with "Watch it again", or with the first sentence in a narrow window. `?at=open`, `talk`, `test`, `ask` or `end` stops it at that moment.

The Claude Code checks need Claude Code. CI runs all of them, on Linux, and `npm test` also on macOS.

The tests stand in for the agents with small fakes. They start no real agent and use none of your limits.

## Rules

- **No dependencies.** Hwyl runs on Node alone.
- **A fix brings a test** that fails without it.
- **Only the user approves.** A message from an agent never counts as an OK. A change to approvals, to the key of the page or to what a side chat may do needs a test.
- **The list of risky commands has two copies**, in `lib/risky.mjs` and `connectors/claude/hooks/register.tsx`. Change both, and add the command to `test/risky.test.mjs`.
- **Comments give the reason.** The code says what it does.
- **English everywhere**, in short sentences and common words.
- **Commit messages** start with `feat:`, `fix:`, `docs:`, `test:` or `chore:` and say what changes for the user.
- **Leave the version alone.** It changes with a release, see [docs/releasing.md](docs/releasing.md).

To connect another agent, read [docs/add-a-tool.md](docs/add-a-tool.md).

## Pull requests

Keep one change in each pull request. You can write it with an agent. Read and run the result before you send it, because you answer for it.

Your contribution is under the [MIT License](LICENSE), like the rest of Hwyl.
