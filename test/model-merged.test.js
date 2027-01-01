'use strict';

// The edition an 8 GB graphics card runs: the model with the adapter merged in, made 4 bits beforehand. It is one folder the
// server reads as it is, without the base model and without a part the official image leaves out.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const yaml = require('js-yaml');

const { localStatePath, snapshotDirectory } = require('./harness');
const {
  GPU_8G, active, adapterFiles, adapterFolder, computer, listen, mergedFiles, mergedFolder, modelsHome, sha256, writeFiles,
} = require('./model-fixtures');

const catalog = require('../src/core/model-catalog.json');
const local = require('../src/core/local-infra');
const store = require('../src/core/model-store');

const OFFICIAL_IMAGE = 'vllm/vllm-openai:v0.35.0';
const GPU_16G = { ...GPU_8G, nvidiaGpuName: 'NVIDIA RTX PRO 4500', nvidiaVramGb: 32 };
const hashes = files => Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)]));
const install = (machine, folder, more) => machine.run(['model', 'install', '--yes', '--adapter', folder, '--dir', machine.project], more);

test('install takes a folder with the merged model: every file is kept with its sha256 and the server runs that folder', async t => {
  const machine = await computer(t);
  const folder = await mergedFolder(machine.sandbox, 'one');
  await writeFiles(folder, { '.cache/x': Buffer.from('not part of the model') });
  const result = await install(machine, folder);
  assert.equal(result.code, 0, result.output);

  const { current } = await active(machine.sandbox);
  assert.match(current, /^[0-9a-f]{12}$/);
  const dir = path.join(modelsHome(machine.sandbox), current);
  const files = mergedFiles('one');
  assert.deepEqual((await fs.readdir(dir)).sort(), [...Object.keys(files), 'model.json'].sort());
  const record = await fs.readJson(path.join(dir, 'model.json'));
  assert.equal(record.form, 'merged-4bit');
  for (const [name, data] of Object.entries(files)) assert.deepEqual(record.files[name], { sha256: sha256(data), bytes: data.length });
  const state = await fs.readJson(localStatePath(machine.sandbox));
  assert.equal(state.vllm.image, OFFICIAL_IMAGE, 'no image is built on this computer for it');
  assert.equal(state.vllm.adapter.edition, current);
  assert.match(result.stdout, /downloads about 13 GB/, 'the base model is not among what is downloaded');

  const second = await install(machine, await adapterFolder(machine.sandbox, 'two'));
  assert.equal(second.code, 0, second.output);
  assert.match((await fs.readJson(localStatePath(machine.sandbox))).vllm.image, /^contexa-local-vllm:/, 'an adapter is still served its own way');
  const back = await machine.run(['model', 'rollback']);
  assert.equal(back.code, 0, back.output);
  assert.equal((await active(machine.sandbox)).current, current);
  assert.equal((await fs.readJson(localStatePath(machine.sandbox))).vllm.image, OFFICIAL_IMAGE);
});

test('install refuses a merged model that is not in 4 bits, was made from another model or is not whole, and changes nothing', async t => {
  const machine = await computer(t);
  const folders = {
    MODEL_ADAPTER_UNFIT: [
      await mergedFolder(machine.sandbox, 'whole', { quantization_config: undefined }),
      await mergedFolder(machine.sandbox, 'eight', { quantization_config: { config_groups: { group_0: { weights: { num_bits: 8 } } } } }),
      await mergedFolder(machine.sandbox, 'other', { hidden_size: 4096 }),
    ],
    MODEL_ADAPTER_INCOMPLETE: [await mergedFolder(machine.sandbox, 'torn')],
  };
  await fs.remove(path.join(folders.MODEL_ADAPTER_INCOMPLETE[0], 'tokenizer.json'));
  const before = await snapshotDirectory(machine.sandbox.root);
  for (const [code, given] of Object.entries(folders)) {
    for (const folder of given) {
      const result = await install(machine, folder);
      assert.equal(result.code, 1, result.output);
      assert.match(result.stderr, new RegExp(code), folder);
    }
  }
  assert.deepEqual(await snapshotDirectory(machine.sandbox.root), before);
});

test('the server is started with the folder of the edition, under the name the engine asks for', () => {
  const adapter = { edition: 'a1a1a1a1a1a1', dir: '/models/a1a1a1a1a1a1', form: 'merged-4bit', rank: null };
  const service = more => yaml.load(local.renderCompose({ vllm: { port: 18100, tierSpec: catalog.tiers.vllm_gpu_8g, adapter, ...more } })).services.vllm;
  const { command, image, build, volumes } = service({});
  assert.match(command, /^--model \/contexa\/models\/a1a1a1a1a1a1 --served-model-name contexa-l1 contexa-l1-agents --load-format safetensors --kv-cache-dtype fp8 /);
  assert.doesNotMatch(command, /--revision|--quantization|lora|Qwen/);
  assert.match(command, /--max-num-seqs 4 --enable-prefix-caching --default-chat-template-kwargs '\{"enable_thinking": false\}' .*--enforce-eager$/);
  assert.deepEqual([image, build], [OFFICIAL_IMAGE, undefined]);
  assert.equal(volumes.find(volume => volume.type === 'bind').target, '/contexa/models/a1a1a1a1a1a1');
  assert.equal(service({ offline: true }).command, command, 'the same without the internet');
});

test('of a published edition an 8 GB card downloads the merged model and a larger one the adapter', async t => {
  const commit = 'a'.repeat(40);
  const [adapter, merged] = [adapterFiles('published'), mergedFiles('published')];
  const asked = [];
  const hub = await listen(t, (request, response) => {
    asked.push(request.url);
    const name = path.posix.basename(request.url);
    const files = request.url === `/example/contexa/resolve/${commit}/merged-4bit/${name}` ? merged
      : request.url === `/example/contexa/resolve/${commit}/${name}` ? adapter : {};
    if (files[name]) response.end(files[name]);
    else response.writeHead(404).end();
  });
  const release = { repository: 'example/contexa', commit, files: hashes(adapter), merged4bit: hashes(merged) };
  const { runInstall } = require('../src/commands/model');
  const saved = { ...process.env };
  const restore = () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  };
  t.after(restore);
  for (const [hardware, form, files] of [[GPU_8G, 'merged-4bit', merged], [GPU_16G, 'adapter', adapter]]) {
    const machine = await computer(t);
    restore();
    for (const [key, value] of Object.entries(machine.env({
      HF_ENDPOINT: hub.url, CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(hardware),
    }))) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    asked.length = 0;
    await runInstall({ dir: machine.project, yes: true }, release);
    const record = await fs.readJson(path.join(modelsHome(machine.sandbox), commit, 'model.json'));
    assert.equal(record.form, form);
    assert.deepEqual(Object.keys(record.files).sort(), Object.keys(files).sort());
    assert.equal(asked.length, Object.keys(files).length, 'nothing else was asked for');
  }
  assert.throws(() => store.releaseSource({ ...release, merged4bit: undefined }, 'merged-4bit'), error => error.code === 'MODEL_RELEASE_INVALID',
    'a release without the form this computer needs is not installed in another one');
});

test('a bundle of the merged model holds no base model, and the other computer is set up from it alone', async t => {
  const from = await computer(t);
  const made = await install(from, await mergedFolder(from.sandbox, 'one'));
  assert.equal(made.code, 0, made.output);
  const parts = ['embedding weights', '{}'].map(text => Buffer.from(text));
  const part = data => ({ digest: `sha256:${sha256(data)}`, size: data.length });
  await writeFiles(from.inContainer('contexa-local-ollama-cpu', '.ollama'), {
    'models/manifests/registry.ollama.ai/library/bge-m3/latest': Buffer.from(JSON.stringify({ config: part(parts[1]), layers: [part(parts[0])] })),
    ...Object.fromEntries(parts.map(data => [`models/blobs/sha256-${sha256(data)}`, data])),
  });
  await fs.outputJson(path.join(from.docker, 'images.json'), [OFFICIAL_IMAGE]);
  const out = path.join(from.sandbox.root, 'usb');
  // Hugging Face cannot be reached from here: nothing of the base model is asked for.
  const bundled = await from.run(['model', 'bundle', '--out', out]);
  assert.equal(bundled.code, 0, bundled.output);
  const list = await fs.readJson(path.join(out, 'bundle.json'));
  assert.deepEqual([list.form, list.baseModel], ['merged-4bit', null]);
  assert.equal(list.images['model-server'], OFFICIAL_IMAGE);
  assert.equal(await fs.pathExists(path.join(out, 'base')), false);
  for (const [name, data] of Object.entries(mergedFiles('one'))) assert.equal(list.files[`adapter/${name}`].sha256, sha256(data), name);

  const to = await computer(t, 'closed-app');
  await fs.ensureDir(to.inContainer('contexa-local-ollama-cpu', '.ollama'));
  const result = await to.run(['model', 'install', '--yes', '--offline', out, '--dir', to.project]);
  assert.equal(result.code, 0, result.output);
  assert.equal((await active(to.sandbox)).current, (await active(from.sandbox)).current);
  const state = await fs.readJson(localStatePath(to.sandbox));
  assert.deepEqual([state.vllm.offline, state.vllm.image], [true, OFFICIAL_IMAGE]);
});
