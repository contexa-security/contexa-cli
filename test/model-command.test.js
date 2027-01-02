'use strict';

// `contexa model install / verify / status / rollback` as child processes on fake local services (no Docker, no GPU).
// The model server is a small HTTP server of the test. A published release is downloaded from another one, in this process,
// so that no test reaches Hugging Face.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('fs-extra');
const http = require('node:http');
const path = require('node:path');
const yaml = require('js-yaml');

const {
  contexaHome, createGradleProject, createSandbox, cliEnv, localStatePath, runCli, runCliSync, snapshotDirectory,
} = require('./harness');
const { active, tensorsFile } = require('./model-fixtures');

const GPU_8G = {
  platform: 'win32', arch: 'x64', isAppleSilicon: false,
  hostRamGb: 64, dockerVmRamGb: 32, diskFreeGb: 100,
  nvidiaGpu: true, nvidiaGpuName: 'NVIDIA GeForce RTX 4060', nvidiaVramGb: 8,
  dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
};
const BASE_MODEL = 'Qwen/Qwen3-4B-Instruct-2507';
const CONFIG_FILE = path.join('src', 'main', 'resources', 'config', 'application.yml');
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

function adapterFiles(seed, config = {}) {
  return {
    'adapter_config.json': Buffer.from(JSON.stringify({ peft_type: 'LORA', base_model_name_or_path: BASE_MODEL, r: 32, ...config })),
    'adapter_model.safetensors': tensorsFile(`weights of ${seed} `.repeat(200)),
  };
}

async function adapterFolder(sandbox, seed, config) {
  const folder = path.join(sandbox.root, `adapter-${seed}`);
  for (const [name, data] of Object.entries(adapterFiles(seed, config))) await fs.outputFile(path.join(folder, name), data);
  await fs.outputFile(path.join(folder, 'training_args.bin'), 'not part of the model');
  return folder;
}

const modelsHome = sandbox => path.join(contexaHome(sandbox), 'models', 'contexa-l1');
const gpuEnv = (sandbox, more = {}) => cliEnv(sandbox, { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(GPU_8G), ...more });

async function newProject(t, name = 'model-app', options = {}) {
  const sandbox = await createSandbox('ctxa-model-');
  t.after(() => fs.remove(sandbox.root));
  return { sandbox, project: await createGradleProject(sandbox.root, name, options) };
}

function install(sandbox, project, folder, more = {}) {
  return runCliSync(['model', 'install', '--yes', '--adapter', folder, '--dir', project], { env: gpuEnv(sandbox, more) });
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}

// A server that lists its models and answers one chat request, as the model server does. `requests` keeps what it was sent.
async function modelServer(t, { edition, models = ['contexa-l1'], answer = '{"status":"ready"}' }) {
  const requests = [];
  const server = await listen(t, (request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.method === 'GET' && request.url === '/v1/models') {
        const card = id => ({ id, object: 'model', root: id === 'contexa-l1' ? `/contexa/models/${edition}` : id });
        response.end(JSON.stringify({ object: 'list', data: [BASE_MODEL, ...models].map(card) }));
      } else if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        requests.push(JSON.parse(body));
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer } }] }));
      } else {
        response.statusCode = 404;
        response.end('{}');
      }
    });
  });
  return { ...server, requests };
}

// The recorded server of this computer is moved to the test's server; the project follows through its own variable.
async function pointAt(sandbox, server) {
  const state = await fs.readJson(localStatePath(sandbox));
  state.vllm.port = server.port;
  await fs.writeJson(localStatePath(sandbox), state);
  return { CONTEXA_DEDICATED_LLM_URL: server.url };
}

test('install --adapter places the two model files, records their sha256 and sets the project up with the dedicated model', async t => {
  const { sandbox, project } = await newProject(t);
  const folder = await adapterFolder(sandbox, 'one');
  const result = install(sandbox, project, folder);
  assert.equal(result.code, 0, result.output);

  const { current, previous } = await active(sandbox);
  assert.match(current, /^[0-9a-f]{12}$/, 'a short identifier made of the files');
  assert.equal(previous, null);
  const dir = path.join(modelsHome(sandbox), current);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['adapter_config.json', 'adapter_model.safetensors', 'model.json']);
  const record = await fs.readJson(path.join(dir, 'model.json'));
  for (const [name, data] of Object.entries(adapterFiles('one'))) {
    assert.deepEqual(record.files[name], { sha256: sha256(data), bytes: data.length });
    assert.equal(sha256(await fs.readFile(path.join(dir, name))), sha256(data));
  }
  const state = await fs.readJson(localStatePath(sandbox));
  assert.equal(state.vllm.adapter.edition, current, 'the server was started with this edition');
  assert.equal(state.vllm.tier, 'vllm_gpu_8g');
  assert.ok(state.postgres && state.ollamaCpu, 'the database and the embeddings are prepared by the same command');

  const config = yaml.load(await fs.readFile(path.join(project, CONFIG_FILE), 'utf8'));
  assert.equal(config.contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.equal(config.contexa.security.zerotrust.mode, 'SHADOW');
  assert.match(await fs.readFile(path.join(project, 'build.gradle'), 'utf8'), /spring-boot-starter-contexa/);
  assert.match(result.stdout, new RegExp(`install the Contexa model, edition ${current}`), result.output);
  assert.match(result.stdout, new RegExp(`Installed and in use: edition ${current}`), result.output);
  assert.equal(result.stdout.split('generative AI').length, 2, 'that an AI decides is said, and said once');
  assert.match(result.stdout, /contexa model verify/);

  const files = await snapshotDirectory(modelsHome(sandbox));
  const again = install(sandbox, project, folder);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await snapshotDirectory(modelsHome(sandbox)), files, 'the same edition again changes neither edition');
});

test('verify passes on an intact installation and says what the one request does not tell', async t => {
  const { sandbox, project } = await newProject(t);
  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'one')).code, 0);
  const { current } = await active(sandbox);
  const server = await modelServer(t, { edition: current });
  const env = cliEnv(sandbox, await pointAt(sandbox, server));

  const result = await runCli(['model', 'verify', '--dir', project], { env });
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /v Model files: 2 files are unchanged/);
  assert.match(result.stdout, /v Model server: http:\/\/127\.0\.0\.1:\d+ serves contexa-l1/);
  assert.match(result.stdout, /v Project settings: this project uses contexa-l1/);
  assert.match(result.stdout, /v Test request: a JSON answer in \d+(\.\d+)? s/);
  assert.match(result.stdout, /form and the time only, not how good the model's decisions are/);
  assert.equal(server.requests.length, 1, 'one request');
  assert.equal(server.requests[0].model, 'contexa-l1');
  assert.equal(server.requests[0].temperature, 0);
});

test('verify names a file that was changed after the installation, and the command that fixes it', async t => {
  const { sandbox, project } = await newProject(t);
  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'one')).code, 0);
  const { current } = await active(sandbox);
  await fs.appendFile(path.join(modelsHome(sandbox), current, 'adapter_model.safetensors'), 'x');
  const server = await modelServer(t, { edition: current });
  const result = await runCli(['model', 'verify', '--dir', project], { env: cliEnv(sandbox, await pointAt(sandbox, server)) });
  assert.equal(result.code, 1, result.output);
  assert.match(result.stdout, /x Model files: changed or missing: adapter_model\.safetensors/);
  assert.match(result.stdout, /-> .*contexa model install/);
});

test('verify fails on a server without the model, on another edition, on a project that points elsewhere and on an answer that is not JSON', async t => {
  const { sandbox, project } = await newProject(t);
  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'one')).code, 0);
  const { current } = await active(sandbox);
  const verify = async (server, env) => {
    const pointed = await pointAt(sandbox, server);
    return runCli(['model', 'verify', '--dir', project], { env: cliEnv(sandbox, env || pointed) });
  };

  const without = await verify(await modelServer(t, { edition: current, models: [] }));
  assert.equal(without.code, 1, without.output);
  assert.match(without.stdout, /x Model server: .* does not serve contexa-l1/);
  assert.match(without.stdout, /! Test request: not sent/);

  const other = await verify(await modelServer(t, { edition: 'abcabcabcabc' }));
  assert.equal(other.code, 1, other.output);
  assert.match(other.stdout, new RegExp(`x Model server: .* runs edition abcabcabcabc, not ${current}`));

  const elsewhere = await verify(await modelServer(t, { edition: current }), { CONTEXA_DEDICATED_LLM_URL: 'http://127.0.0.1:9' });
  assert.equal(elsewhere.code, 1, elsewhere.output);
  assert.match(elsewhere.stdout, /x Project settings: .*http:\/\/127\.0\.0\.1:9\/v1/);

  const text = await verify(await modelServer(t, { edition: current, answer: 'Sure, here is the answer' }));
  assert.equal(text.code, 1, text.output);
  assert.match(text.stdout, /x Test request: the answer is not JSON/);
});

test('verify and status before any installation say so and name the next command', async t => {
  const { sandbox, project } = await newProject(t);
  const before = await snapshotDirectory(sandbox.root);
  const verify = runCliSync(['model', 'verify', '--dir', project], { env: cliEnv(sandbox) });
  assert.equal(verify.code, 1, verify.output);
  assert.match(verify.stdout, /x Model files: no edition is installed/);
  assert.match(verify.stdout, /-> .*contexa model install/);
  const status = runCliSync(['model', 'status', '--dir', project], { env: cliEnv(sandbox) });
  assert.equal(status.code, 0, status.output);
  assert.match(status.stdout, /Edition in use:\s+none/);
  assert.deepEqual(await snapshotDirectory(sandbox.root), before, 'neither command changed anything');
});

test('install without --adapter changes nothing while the catalog names no edition', async t => {
  const { sandbox, project } = await newProject(t);
  const before = await snapshotDirectory(sandbox.root);
  const { runInstall } = require('../src/commands/model');
  await withEnvironment(gpuEnv(sandbox), () => assert.rejects(runInstall({ dir: project, yes: true }, {}), { code: 'MODEL_NOT_PUBLISHED' }));
  assert.deepEqual(await snapshotDirectory(sandbox.root), before);
});

test('the catalog names a release that is complete in every form', () => {
  const { catalog } = require('../src/core/hardware-probe');
  const store = require('../src/core/model-store');
  const { release } = catalog.adapter;
  for (const form of Object.values(catalog.tiers).map(tier => tier.form)) {
    const source = store.releaseSource(release, form);
    assert.equal(source.edition, release.commit, form);
    assert.ok(Object.keys(source.files).length > 0, form);
  }
});

test('install says exactly what is missing on this computer and gives no command of another tool to type', async t => {
  const { sandbox, project } = await newProject(t);
  const folder = await adapterFolder(sandbox, 'one');
  const before = await snapshotDirectory(sandbox.root);
  const missing = hardware => {
    const result = install(sandbox, project, folder, { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify({ ...GPU_8G, ...hardware }) });
    assert.equal(result.code, 1, result.output);
    assert.match(result.stderr, /MODEL_COMPUTER_NOT_READY/);
    assert.match(result.stderr, /contexa model install/);
    return result.stderr;
  };
  assert.match(missing({ dockerDaemon: false, dockerComposeV2: false, dockerNvidiaRuntime: false }), /Docker is installed but not running/);
  assert.match(missing({ dockerCli: false, dockerDaemon: false, dockerComposeV2: false, dockerNvidiaRuntime: false }), /Docker is not installed/);
  assert.match(missing({ dockerNvidiaRuntime: false }), /Docker cannot use the graphics card/);
  assert.match(missing({ nvidiaGpu: false, nvidiaVramGb: 0 }), /NVIDIA graphics card with 8 GB/);
  assert.match(missing({ diskFreeGb: 20 }), /36 GB of free disk space \(20 GB are free\)/);
  assert.match(missing({ diskFreeGb: 9, modelServerImage: true }), /10 GB of free disk space \(9 GB are free\)/);
  assert.deepEqual(await snapshotDirectory(sandbox.root), before);

  for (const language of ['en', 'ko']) {
    const texts = JSON.stringify(require(`../src/i18n/${language}.json`));
    assert.doesNotMatch(texts, /docker (build|run|pull)|pip install|ollama (pull|run)/, language);
  }
});

test('install refuses a folder that is not this model\'s adapter and leaves everything as it was', async t => {
  const { sandbox, project } = await newProject(t);
  const empty = path.join(sandbox.root, 'empty');
  await fs.ensureDir(empty);
  const otherBase = await adapterFolder(sandbox, 'other', { base_model_name_or_path: 'Qwen/Qwen3-8B' });
  const before = await snapshotDirectory(sandbox.root);
  const incomplete = install(sandbox, project, empty);
  assert.equal(incomplete.code, 1, incomplete.output);
  assert.match(incomplete.stderr, /MODEL_ADAPTER_INCOMPLETE .*adapter_config\.json, adapter_model\.safetensors/);
  const foreign = install(sandbox, project, otherBase);
  assert.equal(foreign.code, 1, foreign.output);
  assert.match(foreign.stderr, /MODEL_ADAPTER_UNFIT .*Qwen\/Qwen3-8B/);
  assert.deepEqual(await snapshotDirectory(sandbox.root), before);
});

test('install stops unchanged when the application uses the OpenAI connection itself, and in a folder without an application', async t => {
  const { sandbox, project } = await newProject(t, 'openai-app', {
    yml: 'spring:\n  ai:\n    openai:\n      api-key: ${OPENAI_API_KEY}\n      chat:\n        options:\n          model: gpt-5.5\n',
  });
  const folder = await adapterFolder(sandbox, 'one');
  const nothing = path.join(sandbox.root, 'nothing-here');
  await fs.ensureDir(nothing);
  const before = await snapshotDirectory(sandbox.root);
  const inUse = install(sandbox, project, folder);
  assert.equal(inUse.code, 1, inUse.output);
  assert.match(inUse.stderr, /DEDICATED_OPENAI_IN_USE/);
  const none = install(sandbox, nothing, folder);
  assert.equal(none.code, 1, none.output);
  assert.match(none.stderr, /MODEL_PROJECT_REQUIRED/);
  assert.deepEqual(await snapshotDirectory(sandbox.root), before, 'no model placed, no project file changed, no sample application made');
});

test('install tells which setting of the application keeps the decisions away from the model, and is satisfied once it is changed', async t => {
  const own = (priority, embedding) => [
    'contexa:', '  iam:', '    seed:', '      accounts:', '        enabled: true',
    '  security:', '    zerotrust:', '      mode: ENFORCE',
    '  llm:', '    selection:', '      chat:', `        priority: ${priority}`, '      embedding:', '        priority: ollama',
    '    embedding:', '      ollama:', `        model: ${embedding}`, '',
  ].join('\n');
  const { sandbox, project } = await newProject(t, 'own-settings-app', { yml: own('ollama', 'mxbai-embed-large') });
  const folder = await adapterFolder(sandbox, 'one');
  const embeddings = await listen(t, (request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ models: [{ name: 'bge-m3:latest' }] }));
  });
  const env = { CONTEXA_OLLAMA_EMBEDDING_BASE_URL: embeddings.url };
  const runInstall = () => runCli(['model', 'install', '--yes', '--adapter', folder, '--dir', project], { env: gpuEnv(sandbox, env) });

  const first = await runInstall();
  assert.equal(first.code, 1, first.output);
  assert.match(first.stdout, /does not use it yet: contexa\.llm\.selection\.chat\.priority is ollama in application\.yml; the Contexa model needs openai/);
  assert.match(first.stdout, /does not have the embedding model mxbai-embed-large \(contexa\.llm\.embedding\.ollama\.model in application\.yml\); it has bge-m3/);
  assert.match(first.stdout, /ENFORCE mode, as this application's settings say/, 'the mode of the application, not the one contexa sets');
  assert.doesNotMatch(first.stdout, /SHADOW mode/);
  assert.match(first.stdout, /user admin, password 1111/, 'the sample accounts the application turns on');
  const doctor = await runCli(['doctor', '--dir', project], { env: gpuEnv(sandbox, env) });
  assert.match(doctor.stdout, /priority is ollama in application\.yml; the Contexa model needs openai/, doctor.output);
  assert.match(doctor.stdout, /-> Change contexa\.llm\.selection\.chat\.priority there/);

  await fs.writeFile(path.join(project, 'src', 'main', 'resources', 'application.yml'), own('openai', 'bge-m3'));
  const second = await runInstall();
  assert.equal(second.code, 0, second.output);
  assert.doesNotMatch(second.stdout, /does not use it yet/);
});

test('an application that names the Contexa model in its own files is set up, not refused as one that uses OpenAI', async t => {
  const { sandbox, project } = await newProject(t, 'by-hand-app', {
    yml: [
      'spring:', '  ai:', '    openai:', '      base-url: http://127.0.0.1:18100/v1', '      api-key: contexa-local',
      '      chat:', '        options:', '          model: contexa-l1',
      'contexa:', '  llm:', '    selection:', '      chat:', '        priority: openai',
      '  security:', '    tiered:', '      llm:', '        layer1:', '          model: contexa-l1', '',
    ].join('\n'),
  });
  const result = install(sandbox, project, await adapterFolder(sandbox, 'one'));
  assert.equal(result.code, 0, result.output);
});

test('init with the dedicated model stops unchanged while no edition is installed, and uses the installed one afterwards', async t => {
  const { sandbox, project } = await newProject(t);
  const init = () => runCliSync(['init', '--yes', '--provider', 'dedicated', '--dir', project], { env: gpuEnv(sandbox) });
  const before = await snapshotDirectory(sandbox.root);
  const refused = init();
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.stderr, /DEDICATED_MODEL_NOT_INSTALLED .*contexa model install/);
  assert.deepEqual(await snapshotDirectory(sandbox.root), before);

  const first = await createGradleProject(sandbox.root, 'first-app');
  assert.equal(install(sandbox, first, await adapterFolder(sandbox, 'one')).code, 0);
  const second = init();
  assert.equal(second.code, 0, second.output);
  assert.equal((await fs.readJson(localStatePath(sandbox))).vllm.adapter.edition, (await active(sandbox)).current);
});

test('a second edition keeps the first as the previous one; rollback swaps the two and swaps them back', async t => {
  const { sandbox, project } = await newProject(t);
  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'one')).code, 0);
  const first = (await active(sandbox)).current;

  const alone = runCliSync(['model', 'rollback'], { env: cliEnv(sandbox) });
  assert.equal(alone.code, 1, alone.output);
  assert.match(alone.stderr, /MODEL_NO_PREVIOUS/);
  assert.deepEqual(await active(sandbox), { current: first, previous: null }, 'without a previous edition nothing changes');

  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'two')).code, 0);
  const second = (await active(sandbox)).current;
  assert.notEqual(second, first);
  assert.deepEqual(await active(sandbox), { current: second, previous: first });

  const files = await snapshotDirectory(project);
  const back = runCliSync(['model', 'rollback'], { env: cliEnv(sandbox) });
  assert.equal(back.code, 0, back.output);
  assert.match(back.stdout, new RegExp(`In use again: edition ${first}\\. Kept as the previous one: edition ${second}`));
  assert.deepEqual(await active(sandbox), { current: first, previous: second });
  assert.equal((await fs.readJson(localStatePath(sandbox))).vllm.adapter.edition, first, 'the server runs the edition again');
  assert.deepEqual(await snapshotDirectory(project), files, 'the project keeps its settings: the model keeps its name');

  assert.equal(runCliSync(['model', 'rollback'], { env: cliEnv(sandbox) }).code, 0);
  assert.deepEqual(await active(sandbox), { current: second, previous: first });

  await fs.appendFile(path.join(modelsHome(sandbox), first, 'adapter_model.safetensors'), 'x');
  const damaged = runCliSync(['model', 'rollback'], { env: cliEnv(sandbox) });
  assert.equal(damaged.code, 1, damaged.output);
  assert.match(damaged.stderr, /MODEL_FILES_CHANGED .*adapter_model\.safetensors/);
  assert.deepEqual(await active(sandbox), { current: second, previous: first }, 'a damaged edition is not put in use');
});

test('an installation that fails at the project leaves the edition in use, its server and the project as they were', async t => {
  const { sandbox, project } = await newProject(t);
  const failing = { CONTEXA_TEST_DEPENDENCY_CHECK: 'starter-missing' };
  const projectBefore = await snapshotDirectory(project);
  const firstTry = install(sandbox, project, await adapterFolder(sandbox, 'one'), failing);
  assert.equal(firstTry.code, 1, firstTry.output);
  assert.match(firstTry.stderr, /STARTER_UNAVAILABLE .*run contexa model install again/, 'the command to repeat is the one that was typed');
  assert.deepEqual(await snapshotDirectory(project), projectBefore);
  assert.deepEqual((await snapshotDirectory(modelsHome(sandbox))).filter(item => item.path !== 'active.json'), []);
  assert.equal((await fs.readJson(localStatePath(sandbox))).vllm, null, 'no server is left behind for an edition that is gone');

  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'one')).code, 0);
  const { current } = await active(sandbox);
  const other = await createGradleProject(sandbox.root, 'other-app');
  const otherBefore = await snapshotDirectory(other);
  const failed = install(sandbox, other, await adapterFolder(sandbox, 'two'), failing);
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, new RegExp(`Edition ${current} is in use as before`));
  assert.deepEqual(await active(sandbox), { current, previous: null });
  assert.equal((await fs.readJson(localStatePath(sandbox))).vllm.adapter.edition, current);
  assert.deepEqual((await fs.readdir(modelsHome(sandbox))).sort(), [current, 'active.json'].sort(), 'the new edition is not kept');
  assert.deepEqual(await snapshotDirectory(other), otherBefore);
});

test('a new edition keeps the project\'s own database, commercial second model and hand-edited settings file', async t => {
  const { sandbox, project } = await newProject(t);
  const url = 'jdbc:postgresql://db.internal:5432/own';
  const init = runCliSync(['init', '--yes', '--provider', 'hybrid', '--llm-url', 'http://gpu.internal:18100', '--db-url', url,
    '--db-username', 'owner', '--dir', project], { env: gpuEnv(sandbox) });
  assert.equal(init.code, 0, init.output);
  const first = install(sandbox, project, await adapterFolder(sandbox, 'one'));
  assert.equal(first.code, 0, first.output);
  const file = path.join(project, CONFIG_FILE);
  const config = yaml.load(await fs.readFile(file, 'utf8'));
  assert.equal(config.contexa.datasource.url, `\${CONTEXA_DB_URL:${url}}`);
  assert.equal(config.contexa.datasource.username, '${CONTEXA_DB_USERNAME:owner}');
  assert.equal(config.contexa.llm.bindings.chat['second-pass'].provider, 'anthropic');
  assert.match(config.spring.ai.openai['base-url'], /127\.0\.0\.1:18100/, 'the project now uses the server of this computer');

  // A settings file that was edited stays as it is. While it names another model, the installation says the project is not on it.
  const edited = (await fs.readFile(file, 'utf8')).replace(/(layer1:\s+model: )contexa-l1/, '$1my-model');
  assert.match(edited, /my-model/);
  await fs.writeFile(file, edited);
  const second = install(sandbox, project, await adapterFolder(sandbox, 'two'));
  assert.equal(second.code, 1, second.output);
  assert.equal(await fs.readFile(file, 'utf8'), edited);
  assert.match(second.stdout, /This project does not use it yet: this project uses the model my-model, not contexa-l1/);
});

test('status shows both editions, the server and the project\'s Zero Trust mode, and changes nothing', async t => {
  const { sandbox, project } = await newProject(t);
  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'one')).code, 0);
  assert.equal(install(sandbox, project, await adapterFolder(sandbox, 'two')).code, 0);
  const { current, previous } = await active(sandbox);
  const server = await modelServer(t, { edition: current });
  const env = cliEnv(sandbox, await pointAt(sandbox, server));
  const before = await snapshotDirectory(sandbox.root);

  const shadow = await runCli(['model', 'status', '--dir', project], { env });
  assert.equal(shadow.code, 0, shadow.output);
  assert.match(shadow.stdout, new RegExp(`Edition in use:\\s+${current}`));
  assert.match(shadow.stdout, new RegExp(`Previous edition:\\s+${previous}`));
  assert.match(shadow.stdout, /Model server:\s+http:\/\/127\.0\.0\.1:\d+ serves contexa-l1/);
  assert.match(shadow.stdout, /Zero Trust mode:\s+SHADOW/);
  assert.equal(server.requests.length, 0, 'status sends the model no request');
  assert.deepEqual(await snapshotDirectory(sandbox.root), before);

  const file = path.join(project, CONFIG_FILE);
  await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('mode: SHADOW', 'mode: ENFORCE'));
  const enforce = await runCli(['model', 'status', '--dir', project], { env });
  assert.match(enforce.stdout, /Zero Trust mode:\s+ENFORCE/, enforce.output);
});

// --- a published release, downloaded from a server of the test --------------------------------

async function withEnvironment(values, action) {
  const names = [...new Set([...Object.keys(values), ...Object.keys(process.env)])];
  const saved = { ...process.env };
  for (const name of names) if (name in values) process.env[name] = values[name];
  try {
    return await action();
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}

test('a published edition is downloaded at its commit and used only when every file has the sha256 of the catalog', async t => {
  const { sandbox, project } = await newProject(t);
  const files = adapterFiles('published');
  const commit = 'a'.repeat(40);
  const asked = [];
  // The first answer sends the reader on to another address, as Hugging Face does.
  const hub = await listen(t, (request, response) => {
    asked.push(request.url);
    const name = path.posix.basename(request.url);
    if (request.url === `/example/adapter/resolve/${commit}/${name}`) {
      response.writeHead(307, { location: `/files/${name}` }).end();
    } else if (request.url === `/files/${name}` && files[name]) {
      response.end(files[name]);
    } else {
      response.writeHead(404).end();
    }
  });
  const release = {
    repository: 'example/adapter', commit, files: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)])),
  };
  const { runInstall } = require('../src/commands/model');
  // A card of 16 GB or more runs the adapter; what an 8 GB card downloads is in model-merged.test.js.
  const values = gpuEnv(sandbox, { HF_ENDPOINT: hub.url, CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify({ ...GPU_8G, nvidiaVramGb: 16 }) });
  const run = catalogRelease => withEnvironment(values, () => runInstall({ dir: project, yes: true }, catalogRelease));

  const projectBefore = await snapshotDirectory(project);
  const wrong = { ...release, files: { ...release.files, 'adapter_model.safetensors': 'b'.repeat(64) } };
  await assert.rejects(run(wrong), error => error.code === 'MODEL_HASH_MISMATCH' && /adapter_model\.safetensors/.test(error.message));
  assert.ok(asked.length > 0, 'the files were asked for');
  assert.deepEqual(await snapshotDirectory(project), projectBefore);
  assert.deepEqual(await snapshotDirectory(modelsHome(sandbox)), [], 'what was downloaded is not kept');
  assert.equal(await fs.pathExists(localStatePath(sandbox)), false, 'no service was started for it');

  await assert.rejects(run({ ...release, commit: 'main' }), error => error.code === 'MODEL_RELEASE_INVALID',
    'a name that can move to other files is not a release');

  await run(release);
  assert.deepEqual(await active(sandbox), { current: commit, previous: null });
  assert.equal((await fs.readJson(path.join(modelsHome(sandbox), commit, 'model.json'))).origin.repository, 'example/adapter');
  assert.equal(yaml.load(await fs.readFile(path.join(project, CONFIG_FILE), 'utf8')).contexa.security.tiered.llm.layer1.model, 'contexa-l1');
});

test('the texts of the model commands exist in English and Korean alike', () => {
  const keys = language => Object.keys(require(`../src/i18n/${language}.json`)).filter(key => key.startsWith('models.')).sort();
  assert.ok(keys('en').length > 0);
  assert.deepEqual(keys('en'), keys('ko'));
});
