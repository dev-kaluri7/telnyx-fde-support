import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const root = process.cwd();
const mode = process.argv[2] ?? 'models';
const docker = process.argv.includes('--docker');
const executionEnvironment = docker ? 'docker-linux-x64' : 'windows-x64-baseline';
const containerName = `telnyx-opencode-${process.pid}`;
const selectedModel = 'telnyx/moonshotai/Kimi-K2.6';
const evidencePath = resolve('.devin/opencode-evidence.json');
const inherited = { ...process.env };
let key;
try {
  delete process.env.TELNYX_API_KEY;
  process.loadEnvFile(resolve('.env'));
  key = process.env.TELNYX_API_KEY;
  if (!key?.trim()) throw new Error('Missing key.');
} catch {
  console.error('Cannot load a non-empty TELNYX_API_KEY from .env; no values displayed.');
  process.exit(1);
}
const allowed = new Set(['path', 'systemroot', 'windir', 'comspec', 'pathext', 'temp', 'tmp', 'userprofile', 'homedrive', 'homepath', 'appdata', 'localappdata', 'programfiles', 'programdata', 'os', 'processor_architecture', 'number_of_processors']);
const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => allowed.has(name.toLowerCase())));
const stateRoot = resolve('.devin/opencode-data');
for (const directory of ['config', 'data', 'cache', 'state']) await mkdir(join(stateRoot, directory), { recursive: true });
Object.assign(env, {
  TELNYX_API_KEY: key,
  OPENCODE_CONFIG: resolve('.devin/opencode.json'),
  OPENCODE_TELNYX_MODELS_PATH: resolve('.devin/telnyx-models.json'),
  XDG_CONFIG_HOME: join(stateRoot, 'config'),
  XDG_DATA_HOME: join(stateRoot, 'data'),
  XDG_CACHE_HOME: join(stateRoot, 'cache'),
  XDG_STATE_HOME: join(stateRoot, 'state'),
  OPENCODE_DISABLE_TERMINAL_TITLE: '1',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1'
});
const binary = resolve('.devin/opencode-runtime/node_modules/opencode-windows-x64-baseline/bin/opencode.exe');
const digest = async path => createHash('sha256').update(await readFile(resolve(path))).digest('hex');
const evidence = await readFile(evidencePath, 'utf8').then(JSON.parse).catch(() => ({}));
Object.assign(evidence, { checkedAt: new Date().toISOString(), credentialSource: '.env -> child TELNYX_API_KEY only; no persisted credential copy', cliVersion: '1.19.6', plugin: '@telnyx/opencode', pluginVersion: '0.1.6', selectedModel, variant: 'no-thinking' });
const save = async () => writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
try {
  const response = await fetch('https://api.telnyx.com/v2/ai/models', { headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(25000) });
  evidence.modelCatalogHttpStatus = response.status;
  evidence.authentication = response.ok ? 'accepted for model catalog' : response.status === 401 ? 'rejected' : 'not confirmed by this request';
  if (!response.ok) { await response.body?.cancel(); throw new Error('Model catalog unavailable.'); }
  const body = await response.json();
  evidence.hostedModels = body.data.filter(model => model.owned_by?.toLowerCase() === 'telnyx').map(model => ({ id: model.id, task: model.task }));
  if (!evidence.hostedModels.some(model => `telnyx/${model.id}` === selectedModel && model.task === 'text-generation')) throw new Error('Selected model unavailable.');
  await save();
} catch {
  await save();
  console.error(JSON.stringify({ modelCatalogHttpStatus: evidence.modelCatalogHttpStatus ?? null, outcome: 'Model discovery failed; no credentials or response bodies logged' }));
  process.exit(1);
}
if (!['models', 'task'].includes(mode)) { console.error('Use models or task.'); process.exit(1); }
const prompt = 'Perform a small real coding task in this existing TypeScript project. Read src/observability.ts and test/observability.test.ts using the read tool. Append exactly one unit test to test/observability.test.ts that directly verifies correlationId: the same UUID marker produces the same trace ID; the raw UUID is not emitted; and forwarding the returned trace ID preserves it. Use existing imports and node:test/assert style. Do not add comments. Modify no other files. Do not read .env, credentials, caches or other files. Do not use shell, network, subagents, or run commands. Our supervising process will run tests. Finish with a short summary.';
const args = mode === 'models'
  ? ['models', 'telnyx', '--log-level', 'ERROR']
  : ['run', '--model', selectedModel, '--variant', 'no-thinking', '--format', 'json', '--log-level', 'ERROR', prompt];
const before = mode === 'task' ? await digest('test/observability.test.ts') : undefined;
const start = performance.now();
let command = binary;
let commandArgs = args;
if (docker) {
  await mkdir(resolve('.devin/opencode-runtime-linux'), { recursive: true });
  const config = JSON.parse(await readFile(resolve('.devin/opencode.json'), 'utf8'));
  config.plugin = ['file:///tooling/node_modules/@telnyx/opencode/dist/index.js'];
  Object.assign(env, {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_TELNYX_MODELS_PATH: '/config/telnyx-models.json'
  });
  const mount = (source, target, readonly = true) => ['--mount', `type=bind,source=${resolve(source)},target=${target}${readonly ? ',readonly' : ''}`];
  command = 'docker';
  commandArgs = ['run', '--rm', '--name', containerName, '--workdir', '/workspace',
    ...mount('src', '/workspace/src'), ...mount('test', '/workspace/test', false), ...mount('AGENTS.md', '/workspace/AGENTS.md'),
    ...mount('.devin/telnyx-models.json', '/config/telnyx-models.json'), ...mount('.devin/opencode-runtime-linux', '/tooling', false),
    '--env', 'TELNYX_API_KEY', '--env', 'OPENCODE_CONFIG_CONTENT', '--env', 'OPENCODE_TELNYX_MODELS_PATH',
    '--env', 'XDG_CONFIG_HOME=/tmp/opencode/config', '--env', 'XDG_DATA_HOME=/tmp/opencode/data',
    '--env', 'XDG_CACHE_HOME=/tmp/opencode/cache', '--env', 'XDG_STATE_HOME=/tmp/opencode/state',
    '--env', 'OPENCODE_DISABLE_AUTOUPDATE=1', '--env', 'OPENCODE_DISABLE_MODELS_FETCH=1', 'node:22.21.1-bookworm-slim', 'sh', '-c',
    'npm install --prefix /tooling --no-audit --no-fund --save-exact opencode-ai@1.19.6 @telnyx/opencode@0.1.6 && exec /tooling/node_modules/.bin/opencode "$@"', 'opencode', ...args];
}
const child = spawn(command, commandArgs, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let stdout = '';
let stderr = '';
child.stdout.on('data', chunk => { stdout += chunk; });
child.stderr.on('data', chunk => { stderr += chunk; });
let timedOut = false;
const timeout = setTimeout(() => { timedOut = true; child.kill(); }, mode === 'task' ? 600_000 : 240_000);
const result = await new Promise(resolveResult => {
  child.once('error', () => resolveResult({ exitCode: null, signal: null, spawnFailed: true }));
  child.once('close', (exitCode, signal) => resolveResult({ exitCode, signal, spawnFailed: false }));
});
clearTimeout(timeout);
if (docker) spawnSync('docker', ['stop', '--time', '5', containerName], { env, timeout: 15000, stdio: 'ignore', windowsHide: true });
stdout = stdout.split(key).join('[REDACTED]');
stderr = stderr.split(key).join('[REDACTED]');
const events = stdout.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
const types = {};
for (const event of events) if (['step_start', 'step_finish', 'tool_use', 'text', 'error'].includes(event.type)) types[event.type] = (types[event.type] ?? 0) + 1;
const tools = events.filter(event => event.type === 'tool_use').map(event => ({ tool: ['read', 'edit', 'write', 'apply_patch'].includes(event.part?.tool) ? event.part.tool : 'other', status: ['completed', 'error', 'running', 'pending'].includes(event.part?.state?.status) ? event.part.state.status : 'unknown' }));
const tokenUsage = { input: 0, output: 0, reasoning: 0 };
for (const event of events.filter(event => event.type === 'step_finish')) {
  for (const field of Object.keys(tokenUsage)) if (Number.isFinite(event.part?.tokens?.[field])) tokenUsage[field] += event.part.tokens[field];
}
const sessionId = events.map(event => event.sessionID).find(value => typeof value === 'string' && /^ses_[a-zA-Z0-9]{1,80}$/.test(value)) ?? null;
const summary = { executionEnvironment, sessionId, tokenUsage, ...result, timedOut, durationMs: Math.round(performance.now() - start), eventCounts: types, tools,
  nativeCrashDetected: result.exitCode === 3221225477 || /segmentation fault|panic:|bun has crashed|illegal instruction/i.test(stderr),
  configurationError: /ConfigInvalid|configuration is invalid|Unrecognized key/i.test(stderr),
  providerError: /ProviderModelNotFound|model not found|unknown provider/i.test(stdout + stderr),
  inferenceError: events.some(event => event.type === 'error'),
  inferenceHttpStatuses: [...new Set(events.filter(event => event.type === 'error').map(event => event.error?.data?.statusCode).filter(value => Number.isInteger(value) && value >= 100 && value <= 599))] };
if (mode === 'models') {
  const ids = stdout.split(/\r?\n/).map(line => line.trim()).filter(line => /^telnyx\/[A-Za-z0-9._/-]+$/.test(line));
  evidence.pluginRegisteredModels = ids;
  evidence.modelListExecutions ??= evidence.modelListExecution ? [evidence.modelListExecution] : [];
  evidence.modelListExecutions.push(summary);
  evidence.modelListExecution = summary;
  summary.registeredModels = ids;
  summary.modelRegistrationVerified = ids.includes(selectedModel);
} else {
  evidence.codingTaskExecutions ??= evidence.codingTask ? [evidence.codingTask] : [];
  evidence.codingTask = { ...summary, completedAt: new Date().toISOString(), beforeSha256: before, afterSha256: await digest('test/observability.test.ts'),
    successfulModelExecution: result.exitCode === 0 && !timedOut && !summary.inferenceError && (types.text ?? 0) > 0 && (types.step_finish ?? 0) > 0,
    completedEdit: tools.some(tool => ['edit', 'write', 'apply_patch'].includes(tool.tool) && tool.status === 'completed') };
  evidence.codingTaskExecutions.push(evidence.codingTask);
  if (evidence.codingTask.beforeSha256 !== evidence.codingTask.afterSha256) evidence.verification = { status: 'project checks required after latest coding edit' };
  evidence.requirementStatus = evidence.codingTask.successfulModelExecution && evidence.codingTask.completedEdit && evidence.codingTask.beforeSha256 !== evidence.codingTask.afterSha256
    ? 'model_completion_and_edit_verified_tests_pending'
    : summary.inferenceHttpStatuses.includes(403) ? 'blocked_http_403' : summary.nativeCrashDetected ? 'blocked_native_crash' : 'unsuccessful';
  summary.successfulModelExecution = evidence.codingTask.successfulModelExecution;
  summary.fileChanged = evidence.codingTask.beforeSha256 !== evidence.codingTask.afterSha256;
}
await save();
console.log(JSON.stringify({ mode, model: selectedModel, ...summary }, null, 2));
const verified = mode === 'models' ? summary.modelRegistrationVerified : summary.successfulModelExecution && summary.fileChanged && evidence.codingTask.completedEdit;
process.exitCode = result.exitCode === 0 && !timedOut && !summary.inferenceError && verified ? 0 : 1;
