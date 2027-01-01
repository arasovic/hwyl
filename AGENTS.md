# Hwyl

A local chat for a user and their coding agents. Node only, no dependencies, no build step. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you change something.

## Where things are

- `bin/hwyl` is the command, for the user and for agents.
- `lib/room.mjs` keeps chats, members and messages as files, and writes the prompt each agent gets.
- `lib/host.mjs` runs the agents that Hwyl starts and holds what waits for the user's OK.
- `lib/server.mjs` serves the page and its API. `lib/aside.mjs` runs side chats.
- `lib/risky.mjs` knows which commands need an OK, `lib/changed.mjs` and `lib/inside.mjs` which changes to files. `lib/reading.mjs` knows what a side chat may run.
- `page/` is the page, plain JavaScript and CSS as the browser gets it.
- `site/` is the website, hwyl.dev. Its colors and fonts are copies and it loads nothing from `page/`, so that a change to the app cannot break it.
- `connectors/` has one folder for each tool, see [docs/add-a-tool.md](docs/add-a-tool.md).

## Take care

- Set `HWYL_HOME` to a temporary folder whenever you run Hwyl. The default `~/.hwyl` holds the user's real chats.
- Do not run `hwyl setup` unless the user asks. It changes the settings of their agents.
- Do not start real agents with the user's accounts to test something. They use the user's limits. `npm run test:real` starts them with a made-up model.
- A tag that starts with `v` publishes to npm. Never push one unless the user asks for a release.
- `wrangler deploy` publishes the website. Never run it unless the user asks.
