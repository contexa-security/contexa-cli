'use strict';

// An edition with an adapter of its own for the requests of AI agents. A card of 16 GB lays both adapters on the public base
// model, a card of 8 GB on the 4-bit base model that comes with them; the project is told the name of each.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const yaml = require('js-yaml');

const { createGradleProject, localStatePath, snapshotDirectory } = require('./harness');
const {
  GPU_8G, active, adapterFiles, adapterFolder, computer, listen, mergedFiles, mergedFolder, modelsHome, sha256, withCatalog, writeFiles,
} = require('./model-fixtures');

const catalog = require('../src/core/model-catalog.json');
const { buildContexaSettings } = require('../src/core/injector/config');
const local = require('../src/core/local-infra');
const store = require('../src/core/model-store');

const OFFICIAL_IMAGE = 'vllm/vllm-openai:v0.35.0';
const GPU_16G = JSON.stringify({ ...GPU_8G, nvidiaVramGb: 16 });
const REPOSITORY = 'example/contexa-on-request';
const COMMIT = 'd'.repeat(40);
const TOKEN = 'hf_test_not_a_real_token_2222';
const hashes = files => Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)]));
const under = (folder, files) => Object.fromEntries(Object.entries(files).map(([name, data]) => [`${folder}/${name}`, data]));
const twoAdapters = seed => ({ ...adapterFiles(`${seed} for people`), ...under('agents', adapterFiles(`${seed} for agents`, { r: 64 })) });
const withBase = (seed, config) => ({ ...twoAdapters(seed), ...under('base', mergedFiles(`${seed} base`, config)) });
const install = (machine, folder, more) => machine.run(['model', 'install', '--yes', '--adapter', folder, '--dir', machine.project], more);
const settingsFile = machine => path.join(machine.project, 'src', 'main', 'resources', 'config', 'application.yml');
const settingsOf = async machine => yaml.load(await fs.readFile(settingsFile(machine), 'utf8'));
const llmOf = settings => settings.contexa.security.tiered.llm;

test('an 8 GB card gets both adapters with the 4-bit base model, and the project is told which one judges the requests of agents', async t => {
  const machine = await computer(t);
  const files = withBase('one');
  const folder = await writeFiles(path.join(machine.sandbox.root, 'edition-one'), { ...files, 'agents/notes.md': Buffer.from('not part of it') });
  const result = await install(machine, folder);
  assert.equal(result.code, 0, result.output);

  const { current } = await active(machine.sandbox);
  const record = await fs.readJson(path.join(modelsHome(machine.sandbox), current, 'model.json'));
  assert.equal(record.form, 'adapters-4bit');
  assert.equal(record.rank, 64, 'room for the larger of the two');
  assert.deepEqual(Object.keys(record.files).sort(), Object.keys(files).sort());
  for (const [name, data] of Object.entries(files)) {
    assert.deepEqual(record.files[name], { sha256: sha256(data), bytes: data.length });
    assert.ok((await fs.readFile(path.join(modelsHome(machine.sandbox), current, ...name.split('/')))).equals(data), name);
  }
  const state = await fs.readJson(localStatePath(machine.sandbox));
  assert.deepEqual([state.vllm.image, state.vllm.base, state.vllm.adapter.agents], [OFFICIAL_IMAGE, null, true]);
  assert.deepEqual(llmOf(await settingsOf(machine)), {
    layer1: { model: 'contexa-l1', 'agent-model': 'contexa-l1-agents' },
    layer2: { model: 'contexa-l1', 'agent-model': 'contexa-l1-agents' },
  });
});

test('a project whose edition judges all requests alike is set up without a model for agents', async t => {
  const machine = await computer(t);
  const result = await install(machine, await mergedFolder(machine.sandbox, 'alone'));
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(llmOf(await settingsOf(machine)), { layer1: { model: 'contexa-l1' }, layer2: { model: 'contexa-l1' } });
});

test('the edition before it is put back in use and the project goes on working: every edition answers under both names', async t => {
  const machine = await computer(t);
  assert.equal((await install(machine, await mergedFolder(machine.sandbox, 'before'))).code, 0);
  const before = (await active(machine.sandbox)).current;
  const second = await install(machine, await writeFiles(path.join(machine.sandbox.root, 'edition-two'), withBase('two')));
  assert.equal(second.code, 0, second.output);
  const back = await machine.run(['model', 'rollback']);
  assert.equal(back.code, 0, back.output);
  assert.equal((await active(machine.sandbox)).current, before);
  const { vllm } = await fs.readJson(localStatePath(machine.sandbox));
  assert.deepEqual([vllm.adapter.form, vllm.adapter.agents], ['merged-4bit', undefined]);

  const command = (tier, adapter) => yaml.load(local.renderCompose({ vllm: { port: 18100, tierSpec: catalog.tiers[tier], adapter } })).services.vllm.command;
  const edition = 'a1a1a1a1a1a1';
  const of = more => ({ edition, dir: `/models/${edition}`, rank: 32, ...more });
  const place = `/contexa/models/${edition}`;
  assert.match(command('vllm_gpu_8g', of({ form: 'merged-4bit', rank: null })), new RegExp(`--model ${place} --served-model-name contexa-l1 contexa-l1-agents `));
  assert.match(command('vllm_gpu_16g', of({ form: 'adapter' })), new RegExp(`--max-loras 2 .*--lora-modules contexa-l1=${place} contexa-l1-agents=${place} `));
  assert.match(command('vllm_gpu_16g', of({ form: 'adapter', agents: true })), new RegExp(`--lora-modules contexa-l1=${place} contexa-l1-agents=${place}/agents `));
});

test('the server of an 8 GB card lays both adapters on the base model of the edition and runs without the slow mode', () => {
  const edition = 'b2b2b2b2b2b2';
  const adapter = { edition, dir: `/models/${edition}`, form: 'adapters-4bit', rank: 32, agents: true };
  const service = more => yaml.load(local.renderCompose({ vllm: { port: 18100, tierSpec: catalog.tiers.vllm_gpu_8g, adapter, ...more } })).services.vllm;
  const { command, image, build, volumes } = service({});
  assert.equal(command, `--model /contexa/models/${edition}/base --load-format safetensors --enable-lora --max-loras 2 --max-lora-rank 32 `
    + `--lora-modules contexa-l1=/contexa/models/${edition} contexa-l1-agents=/contexa/models/${edition}/agents --kv-cache-dtype fp8 `
    + `--gpu-memory-utilization 0.8 --max-model-len 10240 --max-num-seqs 4 --enable-prefix-caching `
    + `--default-chat-template-kwargs '{"enable_thinking": false}' --port 8000`);
  assert.deepEqual([image, build], [OFFICIAL_IMAGE, undefined], 'nothing is built on this computer');
  assert.equal(volumes.filter(volume => volume.type === 'bind').length, 1, 'one folder holds all of it');
  assert.equal(service({ offline: true }).command, command, 'the same without the internet');
});

test('of an edition on request a card of 16 GB downloads the two adapters and a card of 8 GB the base model with them', async t => {
  const files = withBase('private');
  const part = (folder, all = files) => Object.fromEntries(Object.entries(hashes(all)).filter(([name]) => path.posix.dirname(name) === folder)
    .map(([name, hash]) => [path.posix.basename(name), hash]));
  const release = { version: '9.9.9', repository: REPOSITORY, commit: COMMIT, files: part('.'), agents: part('agents'), base4bit: part('base') };
  const asked = [];
  const hub = await listen(t, (request, response) => {
    const name = request.url.replace(`/${REPOSITORY}/resolve/${COMMIT}/`, '');
    asked.push(name);
    if (request.headers.authorization !== `Bearer ${TOKEN}` || !files[name]) response.writeHead(404).end();
    else response.end(files[name]);
  });
  const installed = async (given, more = {}) => {
    const machine = await computer(t);
    asked.length = 0;
    const result = await machine.run(['model', 'install', '--yes', '--edition', 'enterprise', '--dir', machine.project],
      { ...withCatalog({ onRequest: { enterprise: given } }), HF_ENDPOINT: hub.url, HF_TOKEN: TOKEN, ...more });
    return { machine, result };
  };

  const small = await installed(release);
  assert.equal(small.result.code, 0, small.result.output);
  assert.deepEqual([...asked].sort(), Object.keys(files).sort());
  const large = await installed(release, { CONTEXA_TEST_HARDWARE_PROBE: GPU_16G });
  assert.equal(large.result.code, 0, large.result.output);
  assert.deepEqual([...asked].sort(), Object.keys(twoAdapters('private')).sort(), 'the base model is the public one there');
  const record = await fs.readJson(path.join(modelsHome(large.machine.sandbox), COMMIT, 'model.json'));
  assert.equal(record.form, 'adapter');
  assert.equal(llmOf(await settingsOf(large.machine)).layer1['agent-model'], 'contexa-l1-agents');

  // An engine that does not know the setting would hand the requests of agents to the adapter for people without a word.
  const ahead = await installed({ ...release, minimumContexa: '99.0.0' });
  assert.equal(ahead.result.code, 1, ahead.result.output);
  assert.match(ahead.result.stderr, /MODEL_NEEDS_NEWER_CONTEXA .*99\.0\.0/);
  assert.deepEqual(asked, []);
  const torn = await installed({ ...release, agents: { 'adapter_config.json': release.agents['adapter_config.json'] } });
  assert.match(torn.result.stderr, /MODEL_RELEASE_INVALID/);
  assert.deepEqual(asked, []);
});

test('a project that names an older Contexa is not set up with an edition that needs a newer one, and one whose version cannot be read is told', async t => {
  const files = twoAdapters('private');
  const part = folder => Object.fromEntries(Object.entries(hashes(files)).filter(([name]) => path.posix.dirname(name) === folder).map(([name, hash]) => [path.posix.basename(name), hash]));
  const release = { version: '9.9.9', repository: REPOSITORY, commit: COMMIT, minimumContexa: '0.6.0', files: part('.'), agents: part('agents') };
  const asked = [];
  const hub = await listen(t, (request, response) => {
    asked.push(request.url);
    response.end(files[request.url.replace(`/${REPOSITORY}/resolve/${COMMIT}/`, '')]);
  });
  const machine = await computer(t);
  const more = { ...withCatalog({ onRequest: { enterprise: release } }), HF_ENDPOINT: hub.url, HF_TOKEN: TOKEN, CONTEXA_TEST_HARDWARE_PROBE: GPU_16G };
  const naming = async (project, version) => {
    const file = path.join(project, 'build.gradle');
    const text = (await fs.readFile(file, 'utf8')).replace(/\n.*spring-boot-starter-contexa.*/, '');
    await fs.writeFile(file, text.replace('dependencies {', `dependencies {\n    implementation "ai.ctxa:spring-boot-starter-contexa:${version}"`));
  };
  const request = () => machine.run(['model', 'install', '--yes', '--edition', 'enterprise', '--dir', machine.project], more);

  await naming(machine.project, '0.5.0');
  const before = await snapshotDirectory(machine.project);
  const old = await request();
  assert.equal(old.code, 1, old.output);
  assert.match(old.stderr, /MODEL_NEEDS_NEWER_CONTEXA .*needs Contexa 0\.6\.0 or later, and the build file of this project names 0\.5\.0/);
  assert.deepEqual([asked, await snapshotDirectory(machine.project)], [[], before]);
  assert.equal(await fs.pathExists(modelsHome(machine.sandbox)), false);

  await naming(machine.project, '0.6.0');
  const fits = await request();
  assert.equal(fits.code, 0, fits.output);
  assert.doesNotMatch(fits.stdout, /could not be read/);

  // Another project on the same computer uses the edition that is in use.
  const second = await createGradleProject(machine.sandbox.root, 'second-app');
  const init = () => machine.run(['init', '--yes', '--provider', 'dedicated', '--dir', second], more);
  await naming(second, '0.5.0');
  const other = await init();
  assert.equal(other.code, 1, other.output);
  assert.match(other.stderr, /MODEL_NEEDS_NEWER_CONTEXA/);
  await naming(second, '${contexaVersion}');
  const unread = await init();
  assert.equal(unread.code, 0, unread.output);
  assert.match(unread.stdout, /needs Contexa 0\.6\.0 or later\. The version of spring-boot-starter-contexa in the build file could not be read/);
});

test('a bundle of two adapters holds their 4-bit base model, needs nothing else, and is refused by a command that installs an older Contexa', async t => {
  const files = withBase('carried');
  const from = await computer(t);
  const made = await install(from, await writeFiles(path.join(from.sandbox.root, 'edition-carried'), files));
  assert.equal(made.code, 0, made.output);
  const parts = ['embedding weights', '{}'].map(text => Buffer.from(text));
  const part = data => ({ digest: `sha256:${sha256(data)}`, size: data.length });
  await writeFiles(from.inContainer('contexa-local-ollama-cpu', '.ollama'), {
    'models/manifests/registry.ollama.ai/library/bge-m3/latest': Buffer.from(JSON.stringify({ config: part(parts[1]), layers: [part(parts[0])] })),
    ...Object.fromEntries(parts.map(data => [`models/blobs/sha256-${sha256(data)}`, data])),
  });
  await fs.outputJson(path.join(from.docker, 'images.json'), [OFFICIAL_IMAGE]);
  const { current } = await active(from.sandbox);
  const recordFile = path.join(modelsHome(from.sandbox), current, 'model.json');
  const record = await fs.readJson(recordFile);
  const out = path.join(from.sandbox.root, 'usb');
  // Hugging Face cannot be reached from here: nothing of the public base model is asked for.
  const bundle = async minimumContexa => {
    await fs.writeJson(recordFile, { ...record, minimumContexa });
    const result = await from.run(['model', 'bundle', '--out', out]);
    assert.equal(result.code, 0, result.output);
    return fs.readJson(path.join(out, 'bundle.json'));
  };
  const to = await computer(t, 'closed-app');
  await fs.ensureDir(to.inContainer('contexa-local-ollama-cpu', '.ollama'));
  const offline = () => to.run(['model', 'install', '--yes', '--offline', out, '--dir', to.project]);

  assert.equal((await bundle('99.0.0')).minimumContexa, '99.0.0');
  const before = await snapshotDirectory(to.sandbox.root);
  const refused = await offline();
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.stderr, /MODEL_NEEDS_NEWER_CONTEXA .*99\.0\.0/);
  assert.deepEqual(await snapshotDirectory(to.sandbox.root), before);

  const list = await bundle(undefined);
  assert.deepEqual([list.form, list.baseModel, list.images['model-server'], list.minimumContexa], ['adapters-4bit', null, OFFICIAL_IMAGE, undefined]);
  for (const [name, data] of Object.entries(files)) assert.equal(list.files[`adapter/${name}`].sha256, sha256(data), name);
  const result = await offline();
  assert.equal(result.code, 0, result.output);
  assert.equal((await active(to.sandbox)).current, current);
  for (const [name, data] of Object.entries(files)) {
    assert.ok((await fs.readFile(path.join(modelsHome(to.sandbox), current, ...name.split('/')))).equals(data), name);
  }
  const { vllm } = await fs.readJson(localStatePath(to.sandbox));
  assert.deepEqual([vllm.offline, vllm.image, vllm.adapter.form, vllm.adapter.agents], [true, OFFICIAL_IMAGE, 'adapters-4bit', true]);
  assert.equal(llmOf(await settingsOf(to)).layer1['agent-model'], 'contexa-l1-agents');
});

test('an edition that is not whole, or whose parts are of another model, is refused and changes nothing', async t => {
  const machine = await computer(t);
  const folder = (name, files) => writeFiles(path.join(machine.sandbox.root, name), files);
  const without = (files, name) => Object.fromEntries(Object.entries(files).filter(([key]) => key !== name));
  const given = [
    [/MODEL_ADAPTER_INCOMPLETE .*agents\/adapter_model\.safetensors/, await folder('no-weights', without(withBase('a'), 'agents/adapter_model.safetensors'))],
    [/MODEL_ADAPTER_INCOMPLETE .*agents\/adapter_config\.json/, await folder('no-agents', { ...adapterFiles('b'), ...under('base', mergedFiles('b')) })],
    [/MODEL_ADAPTER_INCOMPLETE .*base\/tokenizer\.json/, await folder('no-tokenizer', without(withBase('c'), 'base/tokenizer.json'))],
    [/MODEL_ADAPTER_UNFIT/, await folder('base-whole', withBase('d', { quantization_config: undefined }))],
    [/MODEL_ADAPTER_UNFIT/, await folder('agents-other', { ...withBase('e'), ...under('agents', adapterFiles('e', { base_model_name_or_path: 'example/other' })) })],
  ];
  const before = await snapshotDirectory(machine.sandbox.root);
  for (const [reason, path_] of given) {
    const result = await install(machine, path_);
    assert.equal(result.code, 1, result.output);
    assert.match(result.stderr, reason, path_);
  }
  assert.deepEqual(await snapshotDirectory(machine.sandbox.root), before);
});

test('verify tells when the server does not serve the model for agents, and when the project does not ask for it', async t => {
  const machine = await computer(t);
  assert.equal((await install(machine, await writeFiles(path.join(machine.sandbox.root, 'edition-three'), withBase('three')))).code, 0);
  const { current } = await active(machine.sandbox);
  const cards = [{ id: 'contexa-l1', root: `/contexa/models/${current}` }];
  const asked = [];
  let agentsSay = '{"status":"ready"}';
  const server = await listen(t, (request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/v1/models') return response.end(JSON.stringify({ data: cards }));
      const { model } = JSON.parse(body);
      asked.push(model);
      return response.end(JSON.stringify({ choices: [{ message: { content: model === 'contexa-l1' ? '{"status":"ready"}' : agentsSay } }] }));
    });
  });
  const state = await fs.readJson(localStatePath(machine.sandbox));
  await fs.writeJson(localStatePath(machine.sandbox), { ...state, vllm: { ...state.vllm, port: server.port } });
  const settings = settingsFile(machine);
  const text = (await fs.readFile(settings, 'utf8')).replaceAll('127.0.0.1:18100', `127.0.0.1:${server.port}`);
  await fs.writeFile(settings, text);
  const verify = () => machine.run(['model', 'verify', '--dir', machine.project]);

  assert.match((await verify()).output, /does not serve contexa-l1-agents/);
  cards.push({ id: 'contexa-l1-agents', root: `/contexa/models/${current}/agents` });
  asked.length = 0;
  const ready = await verify();
  assert.equal(ready.code, 0, ready.output);
  assert.deepEqual(asked, ['contexa-l1', 'contexa-l1-agents'], 'each of the two is asked');
  agentsSay = 'not an answer';
  const broken = await verify();
  assert.equal(broken.code, 1, broken.output);
  assert.match(broken.output, /v Request \(people\): a JSON answer/);
  assert.match(broken.output, /x Request \(agents\): the answer is not JSON/);
  agentsSay = '{"status":"ready"}';
  await fs.writeFile(settings, text.replaceAll(/^ *agent-model: .*\r?\n/gm, ''));
  const unasked = await verify();
  assert.equal(unasked.code, 1, unasked.output);
  assert.match(unasked.output, /layer1\.agent-model is - and not contexa-l1-agents/);
});

test('with a commercial model in Layer 2 only Layer 1 has a model for agents', () => {
  const settings = provider => buildContexaSettings({
    database: { url: 'jdbc:postgresql://127.0.0.1:55432/app', username: 'contexa', password: 'contexa' }, provider, hostOwnsDatabase: true,
    dedicatedBaseUrl: 'http://127.0.0.1:18100', dedicatedTierSpec: catalog.tiers.vllm_gpu_8g, dedicatedForAgents: true, embeddingModel: 'bge-m3',
  }).contexa.security.tiered.llm;
  assert.equal(settings('dedicated').layer2['agent-model'], 'contexa-l1-agents');
  assert.equal(settings('hybrid').layer1['agent-model'], 'contexa-l1-agents');
  assert.equal(settings('hybrid').layer2['agent-model'], undefined);
});

test('a release that names two adapters and the base model is read for each kind of card, and one without them as before', () => {
  const part = files => hashes(files);
  const release = { repository: REPOSITORY, commit: COMMIT, files: part(adapterFiles('x')), agents: part(adapterFiles('y')), base4bit: part(mergedFiles('z')) };
  assert.equal(store.releaseSource(release, 'merged-4bit').form, 'adapters-4bit');
  assert.equal(store.releaseSource(release, 'adapter').form, 'adapter');
  const published = { repository: REPOSITORY, commit: COMMIT, files: part(adapterFiles('x')), merged4bit: part(mergedFiles('z')) };
  assert.equal(store.releaseSource(published, 'merged-4bit').form, 'merged-4bit');
  assert.deepEqual(Object.keys(store.releaseSource(published, 'adapter').files), ['adapter_config.json', 'adapter_model.safetensors']);
  assert.throws(() => store.releaseSource(release, 'gguf'), error => error.code === 'MODEL_RELEASE_INVALID', 'Ollama has no such edition');
});

test('adapterFolder without the one for agents stays an edition of one adapter', async t => {
  const machine = await computer(t);
  const source = await store.folderSource(await adapterFolder(machine.sandbox, 'single'));
  assert.deepEqual([source.form, Object.keys(source.files)], ['adapter', ['adapter_config.json', 'adapter_model.safetensors']]);
});
