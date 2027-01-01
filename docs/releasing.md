# Release

A tag that starts with `v` publishes. The `Release` workflow runs all of CI on the tagged commit, checks that the tag names the version in `package.json`, publishes to npm and makes the GitHub release. It signs in to npm as a [trusted publisher](https://docs.npmjs.com/trusted-publishers), without a token.

1. Set the new version in `package.json` and in `connectors/claude/.claude-plugin/plugin.json` and `connectors/claude-card/.claude-plugin/plugin.json`. A test fails when they differ.
2. Update the agents on your computer, then run `npm test` and `npm run test:real`. No test opens the Grok Build app: when it has a new version, add a chat of it on the page and see that a message arrives and that a push asks you. Look at what goes into the package with `npm pack --dry-run`.
3. Commit, push `main` and wait for CI.
4. Tag that commit and push the tag:

   ```sh
   git tag "v$(node -p "require('./package.json').version")"
   git push origin "v$(node -p "require('./package.json').version")"
   ```

npm never takes the same version twice, so a mistake needs a new one. When a run fails halfway, run it again. It skips what is already published.

Every open Hwyl names the new version within a day and links to its GitHub release, so write there what is new.

## The website

`npx wrangler deploy` publishes `site/` to [hwyl.dev](https://hwyl.dev). Run it on `main` after CI, signed in to the Cloudflare account that has the domain. `wrangler.jsonc` names the address, and `site/_headers` says what Cloudflare sends with every file.

`site/privacy.html` says what the site stores and who gets data. Change it together with the site, and keep Network Error Logging off for the domain in Cloudflare. Cloudflare can also add the script of Web Analytics by itself. The header in `site/_headers` stops it.

`npx wrangler dev` serves the site with the same headers on your computer.
