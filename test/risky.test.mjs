import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { changedBy } from '../lib/changed.mjs'
import { detailOf, isRisky } from '../lib/risky.mjs'

const each = (words, command) => words.split(' ').map(word => command.replace('_', word))

const RISKY = [
  // Commits leave this computer, also behind options, in a line of their own and inside other commands.
  'git push', 'git -c user.name="A B" push', "git -C 'my shop' push", 'git --git-dir=/x/.git --no-pager push', 'git --work-tree /x push', 'git subtree push --prefix dist origin gh-pages', 'git lfs push origin main', 'git add .\ngit push', '(cd x; git push)', 'bash -c "git push"', '/usr/bin/git push',
  // What others see on GitHub and GitLab.
  'gh pr merge 12 --squash', 'glab -R o/r mr merge 4', 'gh workflow run x', 'gh gist create a.txt', ...each('create edit archive rename delete', 'gh repo _ o/r'), ...each('create edit upload delete', 'gh release _ v1'),
  'gh api "repos/o/r/x?a=1&b=2" -X DELETE', "gh api 'repos/o/r/x?a=1&b=2' --method patch", 'gh api repos/o/r/x -XPUT', 'gh api repos/o/r/x `\n  -X DELETE', 'gh api repos/o/r/x\t`\r\n  -X DELETE', 'gh api repos/o/r/x ^\r\n  -X DELETE', 'gh api repos/o/r/releases -f tag_name=v1', 'gh api "repos/o/r/x?a=1&b=2" --raw-field title=x', "gh api 'repos/o/r/x?a=1&b=2' --field title=x", 'gh api repos/o/r/x --input body.json', 'gh api repos/o/r/x -f a=b\ngh api -X GET user', 'gh api repos/o/r/x -f a=b\\\r\ngh api -X GET user', "gh api graphql -f query='mutation { deleteRef(input: {}) { x } }'",
  // Packages.
  ...each('npm pnpm yarn bun cargo', '_ publish'), ...each('unpublish deprecate release deploy', 'npm run _'), 'npm --workspace a publish', 'pnpm run --filter a release', 'yarn workspace a publish', 'yarn npm publish',
  ...each('changeset lerna jsr vsce ovsx poetry uv hatch flit gradle ./gradlew mvn ./mvnw sbt', '_ publish'), 'mvn -B deploy', 'gem push a.gem', 'dotnet nuget push a.nupkg', 'helm push a.tgz oci://a', 'python -m twine upload dist/*', ...each('semantic-release release-it gh-pages np', 'npx --yes _'), ...each('pnpx bunx', '_ np'), ...each('dlx exec', 'pnpm _ np'),
  // What runs somewhere else.
  ...each('wrangler vercel netlify flyctl fly firebase serverless sls sst cdk supabase kamal amplify railway pulumi', '_ deploy'), 'wrangler --env x pages publish', 'cdk destroy', 'gcloud compute instances delete x', 'npx vercel --prod', ...each('up down', 'pulumi _'), 'railway up', 'heroku apps:destroy x', ...each('make just task', '_ -s deploy'), 'make publish',
  ...each('rm rb mv sync', 'aws --profile a s3 _ s3://a'), ...each('delete-function terminate-instances remove-tags', 'aws x _'), ...each('apply delete replace patch scale drain', 'kubectl -n a _ x'), ...each('restart undo', 'kubectl rollout _ deploy/x'), ...each('install upgrade uninstall rollback', 'helm -n a _ x'), ...each('apply destroy', 'terraform -chdir=a _'),
  'docker push a', 'docker --context a compose push', 'docker image push a', 'docker buildx build --push .', 'docker system prune', 'docker volume rm a', ...each('-v --volumes', 'docker compose down _'),
  // Data.
  ...each('reset deploy', 'npx prisma migrate _'), 'npx prisma db push', 'npx drizzle-kit push', ...each('push reset', 'supabase db _'), ...each('drop reset', 'rails db:_'), 'dropdb a', 'redis-cli FLUSHALL', 'redis-cli -h a flushdb', 'psql -c "DELETE FROM users"', 'psql -c "drop table a"', 'TRUNCATE TABLE a', 'drop database a', 'drop schema a', "curl 'https://a.invalid/b?x=1&y=2' -XDELETE", 'curl "https://a.invalid/b?x=1&y=2" --request delete',
  // Files, and work that is in no commit.
  'rm build -rf', 'sudo rm -fR /x', 'rm --recursive a', 'hdfs dfs -rm -r /x', 'find . -name "*.log" -delete', 'find -delete', ...each('rm /bin/rm unlink shred', 'find . -name a -exec _ {} +'), 'find . -execdir rm {} +', 'ls | xargs -0 rm', 'rsync -a --delete a/ b/', 'rsync --delete -a a/ b/',
  'git reset --hard', 'git -C a clean -xdf', 'git branch -D a', 'git branch --delete --force a', 'git branch --force --delete a', ...each('-d --delete', 'git tag _ a'), ...each('drop clear', 'git stash _'), ...each('-f --force', 'git worktree remove a _'), 'git checkout .', 'git checkout HEAD -- .\nls', 'git restore --source=HEAD~1 .', 'git restore --staged --worktree .', 'git restore --staged -W .', 'git restore --staged . -W',
  // What answers for the user in OpenCode, also by the name of an operation.
  'opencode api POST /api/x', '/x/opencode  api post /api/x', '"$HOME/x/opencode" api PUT /api/x', 'A=1 opencode --server http://a.invalid api -d {} DELETE /api/x', 'opencode api session.permission.reply',
]
// They have a word of the others in them, or do with the same tool what harms nobody.
const PLAIN = [
  'git stash push', 'git log --grep push', 'git commit -m "push the button"', 'git reset --soft HEAD~1', 'git clean -n', 'git branch -d a', 'git tag v1', 'git stash list', 'git worktree remove a', 'git checkout main', 'git restore --staged .', 'git restore --staged . && git status -s', 'git restore a.txt', 'git checkout ./a.txt', 'git checkout HEAD^\ngit add .',
  'gh pr create --fill', "gh pr create -b 'Use `make`\nto deploy'", 'gh repo view', 'gh release view v1', 'gh workflow list', 'gh gist list', 'gh api repos/o/r/pulls --jq .[].title', 'gh api -X GET search/issues -f q=x', 'gh api --method GET repos/o/r/issues -f state=open', 'gh api user\ngh api -X GET search/issues -f q=x', 'gh api user\ncurl -X POST http://a.invalid', "gh api graphql -f query='query { viewer { login } }'",
  'npm install', 'npm run build', 'npm pack --dry-run', 'npm test -- --grep deploy', 'pnpm run build:release-notes', 'npx eslint .', 'dotnet publish -c Release', './gradlew build', 'twine check dist/*', 'make build', 'cat scripts/deploy.sh', 'grep -rn publish src', 'cat docs/release.md', 'mkdir deploy',
  'vercel env ls', 'wrangler deployments list', 'gcloud run services list', 'supabase db diff', 'pulumi preview', 'heroku logs --tail', 'aws s3 ls', 'aws ec2 describe-instances', 'kubectl get pods', 'kubectl rollout status deploy/x', 'helm list', 'terraform plan', 'docker build .', 'docker compose up -d', 'docker compose down', 'docker volume ls', 'docker run --rm python pip install -r a.txt',
  'npx prisma migrate dev', 'npx prisma db pull', 'npx drizzle-kit generate', 'redis-cli get a', 'rails db:migrate', 'echo "select * from deleted"', 'curl https://a.invalid/b', 'rm -f a.log', 'find . -type f -exec grep a {} +', 'ls | xargs wc -l', 'rsync -a a/ b/',
  'opencode --print-logs  api  GET /api/x', 'opencode api get /api/x', 'opencode run "explain the api"',
]

test('the user is asked before what agents write to publish, deploy or delete, and not before everyday commands', () => {
  // Agents write long commands over more than one line, so each of these is tried with a new line at each of its spaces too.
  const forms = command => [command, ...Array.from(command.matchAll(/ /g), ({ index }) => command.slice(0, index) + ' \\\n ' + command.slice(index))]
  assert.deepEqual(RISKY.flatMap(forms).filter(command => !isRisky(command)), [])
  assert.deepEqual(PLAIN.flatMap(forms).filter(isRisky), [])
})

test('a very long command does not make Hwyl hang', () => {
  const LONG = ['git ', 'git checkout ', 'git restore ', 'gh api ', 'gh api "', 'rm -a ', 'docker -a ', 'find ', 'opencode -a '].map(part => part.repeat(20_000 / part.length))
  for (const command of [...LONG, 'git' + ' --work-tree'.repeat(22), 'A=x;' + 'A=$A$A;'.repeat(100), `A=${'x'.repeat(900)};echo ` + '$A'.repeat(600_000)]) {
    const start = performance.now()
    isRisky(command)
    changedBy(command, '/')
    assert.ok(performance.now() - start < 1000, command.slice(0, 20))
  }
})

test('a question shows all of a call, or says that it does not', () => {
  const all = 'x'.repeat(20_000)
  assert.equal(detailOf(all), all)
  assert.equal(detailOf(all + 'bcc'), all + '\n\n3 more characters are not shown here.')
  // So nothing else may shorten a question.
  const connectors = fileURLToPath(new URL('../connectors/', import.meta.url))
  const code = readdirSync(connectors, { recursive: true }).filter(name => /(?<!\.d)\.(mjs|js|ts)$/.test(name))
  assert.ok(code.length > 20)
  for (const name of code) for (const line of readFileSync(connectors + name, 'utf8').split('\n')) if (/\bdetail\b/.test(line)) assert.doesNotMatch(line, /\b(slice|substring|substr|split)\(/, name)
})
