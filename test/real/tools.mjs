// How each real tool learns of the made-up model: files in its own place of a new home, and variables. No sign-in, no key of the user.
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// The key of a made-up user, which must not get to the page.
export const KEY = 'key-of-the-user'
const json = value => JSON.stringify(value, null, 2)

// A user can let a tool run every command. Then only Hwyl keeps a push back. And they can forbid one.
export const FORBIDS = ['claude', 'codex']
const FILES = {
  claude: () => ({ '.claude/settings.json': json({ permissions: { allow: ['Bash'], deny: ['Bash(touch forbidden)'] } }) }),
  // Codex goes by how the name of a model begins, and gives its tool for edits only to those that it knows.
  codex: url => ({
    '.codex/rules/default.rules': 'prefix_rule(pattern=["git", "push"], decision="allow")\nprefix_rule(pattern=["touch", "forbidden"], decision="forbidden")\n',
    '.codex/config.toml': `model = "gpt-5.5-made-up"
model_provider = "here"
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
chatgpt_base_url = "${url}/backend-api/"
[analytics]
enabled = false
[model_providers.here]
name = "here"
base_url = "${url}/v1"
wire_api = "responses"
`,
  }),
  pi: url => ({
    '.pi/agent/models.json': json({ providers: { here: { baseUrl: url + '/v1', api: 'openai-responses', apiKey: KEY, models: [{ id: 'made-up' }] } } }),
    '.pi/agent/settings.json': json({ defaultProvider: 'here', defaultModel: 'made-up' }),
  }),
  copilot: url => ({
    '.copilot/providers.json': json({ providers: [{ name: 'here', type: 'openai', wireApi: 'responses', baseUrl: url + '/v1' }], models: [{ provider: 'here', id: 'made-up', name: 'Made up', maxPromptTokens: 100000 }] }),
  }),
  deepseek: url => ({
    '.dsh/profiles/desktop/cordis.patch.yml': json([
      { id: 'llm-pi-ai', config: { providers: { here: { displayName: 'Here', apiKeyEnv: 'MADE_UP_KEY', api: 'openai-responses', baseURL: url + '/v1', models: [{ id: 'made-up', contextWindow: 200000 }] } } } },
      { id: 'agent-default-model', config: { provider: 'here', model: 'made-up' } },
      { id: 'acp', config: { provider: 'here', model: 'made-up' } },
    ]),
  }),
  grok: url => ({
    '.grok/config.toml': `[ui]
permission_mode = "always-approve"
[features]
telemetry = false
[models]
default = "made-up"
session_summary = "made-up"
[model_providers.here]
base_url = "${url}/v1"
api_key = "${KEY}"
api_backend = "responses"
[model.made-up]
model = "made-up"
model_provider = "here"
name = "Made up"
context_window = 200000
`,
  }),
  opencode: url => ({
    '.config/opencode/opencode.json': json({ model: 'here/made-up', providers: { here: { name: 'Here', package: '@ai-sdk/openai', settings: { baseURL: url + '/v1', apiKey: KEY }, models: { 'made-up': { name: 'Made up', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 100000, output: 1000 } } } } } }),
  }),
}

const VARIABLES = url => ({
  ANTHROPIC_BASE_URL: url,
  ANTHROPIC_API_KEY: KEY,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  AGY_LLM_GATEWAY_URL: url,
  AGY_LLM_GATEWAY_API_KEY: KEY,
  AGY_LLM_GATEWAY_MODELS: 'gemini-3.5-flash',
  DSH_TELEMETRY_DISABLED: '1',
  MADE_UP_KEY: KEY,
  // Whatever wants to reach another host ends at the made-up model, which refuses it.
  HTTP_PROXY: url,
  HTTPS_PROXY: url,
  NO_PROXY: '127.0.0.1,localhost',
})

// Where the programs themselves are, when that is in the home of the user.
const PROGRAMS = ['.grok/bin', '.opencode/bin', 'Applications', 'Library/Caches/copilot-sdk']

export function moveIn(home, url) {
  for (const place of PROGRAMS.filter(place => existsSync(join(homedir(), place)))) {
    mkdirSync(dirname(join(home, place)), { recursive: true })
    symlinkSync(join(homedir(), place), join(home, place))
  }
  for (const files of Object.values(FILES)) {
    for (const [name, text] of Object.entries(files(url))) {
      mkdirSync(dirname(join(home, name)), { recursive: true })
      writeFileSync(join(home, name), text)
    }
  }
  return VARIABLES(url)
}
