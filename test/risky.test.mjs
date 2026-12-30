import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { detailOf, isRisky } from '../lib/risky.mjs'

const RISKY = [
  'gh api repos/o/r/releases -f tag_name=v1', 'gh api repos/o/r/issues --field title=x', 'gh api repos/o/r/x --input body.json', 'gh api "repos/o/r/x?a=1&b=2" -X DELETE', "gh api graphql -f query='mutation { deleteRef(input: {}) { x } }'",
  'gh repo create o/r --public --source . --push', 'gh repo edit --visibility public', 'gh repo archive o/r', 'gh gist create a.txt', 'gh release upload v1 a.zip', 'gh release edit v1 --draft=false', 'glab mr merge 4', 'gh pr merge --auto --squash 12',
  'git --git-dir /x/.git push', 'git -c user.name="A B" push', 'git subtree push --prefix dist origin gh-pages', 'git lfs push origin main', 'git push --force-with-lease', 'bash -c "git push"', 'GIT_SSH_COMMAND="ssh -i k" git push origin HEAD', 'git add . && git commit -m "x" && git push', 'git add .\ngit push', '(cd x; git push)', 'git push origin --delete x', '/usr/bin/git push',
  'npm unpublish a@1', 'npm deprecate a@1 "x"', 'npx changeset publish', 'pnpm changeset publish', 'npx lerna publish --yes', 'npx semantic-release', 'npm run release', 'pnpm release', 'cargo release patch --execute', 'twine upload dist/*', 'python -m twine upload dist/*', 'poetry publish --build', 'uv publish', 'gem push a.gem', 'mvn -B deploy', './gradlew publish', 'npx jsr publish', 'vsce publish', 'dotnet nuget push a.nupkg',
  'npx serverless deploy', 'npx cdk deploy --all', 'cdk destroy', 'pulumi up --yes', 'railway up', 'heroku apps:destroy x', 'gcloud run deploy x', 'gcloud compute instances delete x', 'supabase db push', 'supabase db reset', 'supabase functions deploy x', 'aws s3 rm s3://a --recursive', 'aws s3 sync dist s3://a', 'aws ec2 terminate-instances --instance-ids i', 'aws lambda delete-function --function-name x', 'helm upgrade --install a b', 'helm uninstall a', 'make deploy', 'just deploy prod', 'firebase deploy --only hosting', 'fly deploy', 'npx netlify deploy --prod', 'npx vercel --prod', 'npx gh-pages -d dist',
  'npx prisma migrate reset --force', 'npx prisma migrate deploy', 'npx prisma db push', 'npx drizzle-kit push', 'dropdb app', 'psql -c "DELETE FROM users"', 'psql -c "drop table x"', 'redis-cli FLUSHALL', 'redis-cli -h x flushdb', 'rails db:drop', 'kubectl rollout restart deploy/x', 'kubectl scale deploy/x --replicas=0', 'kubectl -n a patch svc x -p {}',
  'find . -name "*.log" -delete', 'find . -name x -exec rm {} \\;', 'ls | xargs rm', 'rm build -rf', 'rm -f -r a', 'sudo rm -fr /x', 'git tag -d v1', 'git branch --delete --force x', 'git checkout HEAD -- .', 'git checkout -- .', 'git restore --source=HEAD~1 .', 'rsync -a --delete a/ b/', 'git clean -fdx', 'git branch -D x', 'git stash drop', 'curl -XDELETE https://a/b', 'curl "https://a/b?x=1&y=2" -X DELETE',
]
const PLAIN = [
  'git status', 'git stash push', 'git log --grep push', 'git commit -m "push the button"', 'git fetch --all', 'git pull --rebase', 'git checkout -b x', 'git checkout main', 'git restore --staged .', 'git restore a.txt', 'git branch -d x', 'git tag v1', 'git tag -l', 'git diff --stat', 'git rebase main',
  'gh api repos/o/r', 'gh api repos/o/r/pulls --jq .[].title', 'gh api -X GET search/issues -f q=x', 'gh api --method GET repos/o/r/issues -f state=open', "gh api graphql -f query='query { viewer { login } }'", 'gh pr view 4', 'gh pr create --fill', 'gh repo view', 'gh repo clone o/r', 'gh release view v1', 'gh release list', 'gh run watch 4',
  'npm install', 'npm run build', 'npm test', 'npm run dev', 'pnpm install --frozen-lockfile', 'npm view a version', 'npm pack --dry-run', 'pnpm run build:release-notes', 'dotnet publish -c Release', './gradlew build', 'mvn test', 'uv run pytest', 'poetry install', 'cargo build --release', 'make', 'make build', 'make test',
  'aws s3 ls', 'aws ec2 describe-instances', 'gcloud run services list', 'supabase start', 'supabase db diff', 'helm list', 'helm template a b', 'pulumi preview', 'cdk diff', 'railway status', 'heroku logs --tail', 'npx prisma generate', 'npx prisma migrate dev', 'npx prisma studio', 'npx drizzle-kit generate', 'redis-cli get x', 'kubectl get pods', 'kubectl rollout status deploy/x', 'kubectl logs x', 'docker compose up -d', 'docker build .', 'docker pull x',
  'find . -name "*.ts"', 'find . -type f -exec grep x {} +', 'ls | xargs wc -l', 'rm notes.txt', 'rm -f a.log', 'rsync -a a/ b/', 'curl https://a/b', 'cat scripts/deploy.sh', 'rg deploy docs', 'grep -rn publish src', 'cat docs/release.md', 'mkdir deploy', 'npm test -- --grep deploy', 'vercel env ls', 'wrangler dev', 'wrangler deployments list', 'terraform plan', 'echo "select * from deleted"',
]

test('the user is asked before what agents write to publish, deploy or delete', () => {
  assert.deepEqual(RISKY.filter(command => !isRisky(command)), [])
})

test('and not before everyday commands', () => {
  assert.deepEqual(PLAIN.filter(isRisky), [])
})

test('a very long command is looked at quickly', () => {
  for (const part of ['git ', 'git checkout ', 'gh api ', 'gh api "', 'rm -a ', 'docker -a ', 'find ']) {
    const start = performance.now()
    isRisky(part.repeat(20_000 / part.length))
    assert.ok(performance.now() - start < 1000, part)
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
