'use strict';

// `contexa model bundle` and `contexa model install --offline`: one computer with the internet, one without. Local services are
// the fake ones, docker is test/fake-docker.cjs, and the base model comes from an HTTP server of the test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const yaml = require('js-yaml');

const { localStatePath, snapshotDirectory } = require('./harness');
const {
  BASE_MODEL, GPU_8G, active, adapterFiles, adapterFolder, computer, gitBlob, listen, modelsHome, sha256, withCatalog, writeFiles,
} = require('./model-fixtures');

const catalog = require('../src/core/model-catalog.json');
const local = require('../src/core/local-infra');

const REVISION = catalog.adapter.baseRevision;
const SERVER_IMAGE = 'contexa-local-vllm:0.35.0-0.0.3-0.51.0';
const IMAGES = [SERVER_IMAGE, 'pgvector/pgvector:pg16', 'ollama/ollama:0.40.25', 'axllent/mailpit:v1.33'];
const BASE_FILES = {
  'config.json': Buffer.from('{"model_type":"qwen3"}'),
  'model.safetensors': Buffer.from('base weights '.repeat(300)),
  'LICENSE': Buffer.from('Apache License'),
};
const SNAPSHOT = ['hub', 'models--Qwen--Qwen3-4B-Instruct-2507', 'snapshots', REVISION];

// The Hugging Face of the test: the list of the base model's files at the pinned commit, and the files.
async function hub(t, files = BASE_FILES) {
  const asked = [];
  const server = await listen(t, (request, response) => {
    asked.push(request.url);
    if (request.url === `/api/models/${BASE_MODEL}/tree/${REVISION}?recursive=true`) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(Object.entries(BASE_FILES).map(([name, data]) => ({
        type: 'file', path: name, size: data.length, oid: gitBlob(data),
        ...(name.endsWith('.safetensors') ? { oid: 'f'.repeat(40), lfs: { oid: sha256(data), size: data.length, pointerSize: 130 } } : {}),
      }))));
      return;
    }
    const name = path.posix.basename(request.url);
    if (request.url === `/${BASE_MODEL}/resolve/${REVISION}/${name}` && files[name]) response.end(files[name]);
    else response.writeHead(404).end();
  });
  return { ...server, asked };
}

// The embedding model as Ollama keeps it: a list of parts, and the parts under their sha256.
function ollamaFiles() {
  const parts = ['embedding weights '.repeat(100), 'license', '{}'].map(text => Buffer.from(text));
  const part = data => ({ digest: `sha256:${sha256(data)}`, size: data.length });
  return {
    'models/manifests/registry.ollama.ai/library/bge-m3/latest': Buffer.from(JSON.stringify({
      schemaVersion: 2, config: part(parts[2]), layers: parts.slice(0, 2).map(part),
    })),
    ...Object.fromEntries(parts.map(data => [`models/blobs/sha256-${sha256(data)}`, data])),
  };
}

// The computer with the internet, with the model installed: the server's image was built there and Ollama has its model.
async function connected(t) {
  const machine = await computer(t);
  const installed = await machine.run(['model', 'install', '--yes', '--adapter', await adapterFolder(machine.sandbox, 'one'),
    '--dir', machine.project]);
  assert.equal(installed.code, 0, installed.output);
  await writeFiles(machine.inContainer('contexa-local-ollama-cpu', '.ollama'), ollamaFiles());
  await fs.outputJson(path.join(machine.docker, 'images.json'), IMAGES.slice(0, 2));
  return { ...machine, out: path.join(machine.sandbox.root, 'usb', 'contexa-bundle') };
}

async function madeBundle(t) {
  const from = await connected(t);
  const result = await from.run(['model', 'bundle', '--out', from.out], { HF_ENDPOINT: (await hub(t)).url });
  assert.equal(result.code, 0, result.output);
  return { ...from, result };
}

// The computer without the internet. Its Ollama container is there because the fake plan calls it running.
async function closed(t) {
  const machine = await computer(t, 'closed-app');
  await fs.ensureDir(machine.inContainer('contexa-local-ollama-cpu', '.ollama'));
  return {
    ...machine,
    install: (bundle, more) => machine.run(['model', 'install', '--yes', '--offline', bundle, '--dir', machine.project], more),
  };
}

test('bundle puts everything install downloads into one folder and lists the sha256 and size of every file', async t => {
  const { out, result, sandbox, calls } = await madeBundle(t);
  const { current } = await active(sandbox);
  const list = await fs.readJson(path.join(out, 'bundle.json'));
  const onDisk = (await snapshotDirectory(out)).filter(item => item.type === 'file' && item.path !== 'bundle.json');

  assert.deepEqual(Object.keys(list.files).sort(), onDisk.map(item => item.path).sort(), 'every file is listed, nothing else is there');
  for (const { path: name, sha256: actual } of onDisk) {
    assert.deepEqual(list.files[name], { sha256: actual, bytes: (await fs.stat(path.join(out, name))).size }, name);
  }
  const holds = (name, data) => assert.equal(list.files[name] && list.files[name].sha256, sha256(data), name);
  for (const [name, data] of Object.entries(adapterFiles('one'))) holds(`adapter/${name}`, data);
  for (const [name, data] of Object.entries(BASE_FILES)) holds(['base', ...SNAPSHOT, name].join('/'), data);
  for (const [name, data] of Object.entries(ollamaFiles())) holds(`embedding/${name}`, data);
  assert.deepEqual(Object.values(list.images).sort(), [...IMAGES].sort());
  for (const [name, image] of Object.entries(list.images)) holds(`images/${name}.tar`, `image ${image}\n`);

  assert.equal(list.edition, current);
  assert.equal(list.tier, 'vllm_gpu_8g');
  assert.deepEqual([list.baseModel, list.baseRevision, list.embeddingModel], [BASE_MODEL, REVISION, 'bge-m3']);
  const pulled = (await calls()).filter(args => args[0] === 'pull').map(args => args[1]);
  assert.deepEqual(pulled.sort(), IMAGES.slice(2).sort(), 'an image that is not on this computer is downloaded for the bundle');

  assert.match(result.stdout, new RegExp(sha256(await fs.readFile(path.join(out, 'bundle.json')))), 'the sha256 of the list itself');
  assert.match(result.stdout, /contexa model install --offline/);
  assert.match(result.stdout, /ai\.ctxa:spring-boot-starter-contexa:/, 'what the build of the application still needs');
});

test('a bundle that was interrupted is not one yet; the same command again keeps the files that are right', async t => {
  const from = await connected(t);
  const damaged = await hub(t, { ...BASE_FILES, 'model.safetensors': Buffer.from('something else') });
  const failed = await from.run(['model', 'bundle', '--out', from.out], { HF_ENDPOINT: damaged.url });
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.stderr, /MODEL_HASH_MISMATCH .*model\.safetensors/);

  const to = await closed(t);
  const refused = await to.install(from.out);
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.stderr, /MODEL_BUNDLE_UNFINISHED/);

  const good = await hub(t);
  const again = await from.run(['model', 'bundle', '--out', from.out], { HF_ENDPOINT: good.url });
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(good.asked.filter(url => /config\.json$/.test(url)), [], 'a file that is there and right is not downloaded again');
  assert.equal(good.asked.filter(url => /model\.safetensors$/.test(url)).length, 1);

  const made = await snapshotDirectory(from.out, { exclude: ['bundle.json'] });
  await writeFiles(from.out, {
    'base/hub/models--Old--Model/snapshots/1/config.json': 'an earlier base model',
    'embedding/models/manifests/registry.ollama.ai/library/old-model/latest': 'an earlier embedding model',
  });
  assert.equal((await from.run(['model', 'bundle', '--out', from.out], { HF_ENDPOINT: good.url })).code, 0);
  const files = items => items.filter(item => item.type === 'file');
  assert.deepEqual(files(await snapshotDirectory(from.out, { exclude: ['bundle.json'] })), files(made),
    'nothing of an earlier version stays in the folder');
});

test('bundle changes nothing before a model is installed, and does not write into a folder with other files', async t => {
  const fresh = await computer(t);
  const out = path.join(fresh.sandbox.root, 'bundle');
  const early = await fresh.run(['model', 'bundle', '--out', out]);
  assert.equal(early.code, 1, early.output);
  assert.match(early.stderr, /MODEL_NOT_INSTALLED .*contexa model install/);
  assert.equal(await fs.pathExists(out), false);

  const from = await connected(t);
  const stopped = await from.run(['model', 'bundle', '--out', from.out], { FAKE_DOCKER_STOPPED: '1' });
  assert.equal(stopped.code, 1, stopped.output);
  assert.match(stopped.stderr, /DOCKER_STOPPED/);
  assert.equal(await fs.pathExists(from.out), false);

  await fs.outputFile(path.join(from.out, 'images', 'holiday.jpg'), 'mine');
  const before = await snapshotDirectory(from.out);
  const other = await from.run(['model', 'bundle', '--out', from.out], { HF_ENDPOINT: (await hub(t)).url });
  assert.equal(other.code, 1, other.output);
  assert.match(other.stderr, /MODEL_BUNDLE_FOLDER_IN_USE/);
  assert.deepEqual(await snapshotDirectory(from.out), before);
});

test('install --offline sets the other computer up from the bundle alone and keeps its model server from going out', async t => {
  const from = await madeBundle(t);
  const to = await closed(t);
  const result = await to.install(from.out);
  assert.equal(result.code, 0, result.output);

  const { current } = await active(from.sandbox);
  assert.deepEqual(await active(to.sandbox), { current, previous: null }, 'the edition keeps its name');
  assert.equal((await fs.readJson(path.join(modelsHome(to.sandbox), current, 'model.json'))).origin.type, 'bundle');
  const state = await fs.readJson(localStatePath(to.sandbox));
  assert.equal(state.vllm.adapter.edition, current);
  assert.equal(state.vllm.offline, true);

  assert.deepEqual((await fs.readJson(path.join(to.docker, 'images.json'))).sort(), [...IMAGES].sort(), 'every image is loaded');
  for (const [name, data] of Object.entries(BASE_FILES)) {
    assert.deepEqual(await fs.readFile(to.inContainer('contexa-local-vllm', '.cache', 'huggingface', ...SNAPSHOT, name)), data, name);
  }
  for (const [name, data] of Object.entries(ollamaFiles())) {
    assert.deepEqual(await fs.readFile(to.inContainer('contexa-local-ollama-cpu', '.ollama', ...name.split('/'))), data, name);
  }
  assert.deepEqual((await to.calls()).filter(args => args.includes('pull') || args.includes('build')), []);
  const config = yaml.load(await fs.readFile(path.join(to.project, 'src', 'main', 'resources', 'config', 'application.yml'), 'utf8'));
  assert.equal(config.contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.match(result.stdout, new RegExp(sha256(await fs.readFile(path.join(from.out, 'bundle.json')))), 'to compare with the first computer');
  assert.doesNotMatch(result.stdout, /downloads? (about|the images|the models)/i, 'nothing is announced as a download');

  const loads = async () => (await to.calls()).filter(args => args[0] === 'load').length;
  const loaded = await loads();
  const again = await to.install(from.out);
  assert.equal(again.code, 0, again.output);
  assert.equal(await loads(), loaded, 'an image that is there is not loaded again');

  const other = await to.run(['model', 'install', '--yes', '--adapter', await adapterFolder(to.sandbox, 'two'), '--dir', to.project]);
  assert.equal(other.code, 0, other.output);
  assert.equal((await fs.readJson(localStatePath(to.sandbox))).vllm.offline, true, 'another edition later leaves the server offline');
});

test('install --offline stops unchanged at a file that is different, missing or not in the list', async t => {
  const from = await madeBundle(t);
  const to = await closed(t);
  const before = await snapshotDirectory(to.sandbox.root);
  const file = name => path.join(from.out, ...name.split('/'));
  const refuses = async (pattern, change, undo) => {
    await change();
    const result = await to.install(from.out);
    assert.equal(result.code, 1, result.output);
    assert.match(result.stderr, /MODEL_BUNDLE_DAMAGED/);
    assert.match(result.stderr, pattern);
    assert.deepEqual(await snapshotDirectory(to.sandbox.root), before, 'nothing was changed, and docker was not asked for anything');
    await undo();
  };
  const image = file('images/postgres.tar');
  const saved = await fs.readFile(image);
  await refuses(/images\/postgres\.tar/, () => fs.appendFile(image, 'x'), () => fs.writeFile(image, saved));
  const weights = file(['base', ...SNAPSHOT, 'model.safetensors'].join('/'));
  await refuses(/model\.safetensors/, () => fs.remove(weights), () => fs.writeFile(weights, BASE_FILES['model.safetensors']));
  await refuses(/adapter\/extra\.py/, () => fs.writeFile(file('adapter/extra.py'), 'x'), () => fs.remove(file('adapter/extra.py')));
  const good = await to.install(from.out);
  assert.equal(good.code, 0, good.output);
});

test('install --offline refuses a bundle of another graphics card size or another contexa version, and a folder that is none', async t => {
  const from = await madeBundle(t);
  const to = await closed(t);
  const before = await snapshotDirectory(to.sandbox.root);
  const big = await to.install(from.out, { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify({ ...GPU_8G, nvidiaVramGb: 24 }) });
  assert.equal(big.code, 1, big.output);
  assert.match(big.stderr, /MODEL_BUNDLE_OTHER_COMPUTER/);

  const listFile = path.join(from.out, 'bundle.json');
  const list = await fs.readJson(listFile);
  await fs.writeJson(listFile, { ...list, cliVersion: '9.9.9', images: { ...list.images, 'model-server': 'vllm/vllm-openai:v9' } });
  const newer = await to.install(from.out);
  assert.equal(newer.code, 1, newer.output);
  assert.match(newer.stderr, /MODEL_BUNDLE_OTHER_VERSION .*9\.9\.9/);

  const none = await to.install(to.project);
  assert.equal(none.code, 1, none.output);
  assert.match(none.stderr, /MODEL_BUNDLE_UNFINISHED/);
  assert.deepEqual(await snapshotDirectory(to.sandbox.root), before);
});

test('a bundle can name an edition of Contexa only when its files are those of that edition', async t => {
  const from = await madeBundle(t);
  const to = await closed(t);
  const before = await snapshotDirectory(to.sandbox.root);
  const listFile = path.join(from.out, 'bundle.json');
  const list = await fs.readJson(listFile);
  const { release, onRequest, earlier } = catalog.adapter;
  for (const commit of [release.commit, onRequest.enterprise.commit, ...Object.keys(earlier)]) {
    await fs.writeJson(listFile, { ...list, edition: commit });
    const refused = await to.install(from.out);
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.stderr, new RegExp(`MODEL_BUNDLE_NOT_THE_RELEASE .*${commit}`));
    assert.deepEqual(await snapshotDirectory(to.sandbox.root), before);
  }

  const commit = 'c'.repeat(40);
  const files = Object.fromEntries(Object.entries(list.files).filter(([name]) => name.startsWith('adapter/')).map(([name, file]) => [name.slice('adapter/'.length), file.sha256]));
  await fs.writeJson(listFile, { ...list, edition: commit });
  const good = await to.install(from.out, withCatalog({ earlier: { [commit]: { edition: 'community', version: '1.0.1', files } } }));
  assert.equal(good.code, 0, good.output);
  assert.match(good.stdout, /Contexa Community 4B 1\.0\.1 \(cccccccccccc\)/);
  assert.equal((await active(to.sandbox)).current, commit);
});

test('when the build cannot get the Java dependencies, install --offline names them and leaves the project as it was', async t => {
  const from = await madeBundle(t);
  const to = await closed(t);
  const before = await snapshotDirectory(to.project);
  const result = await to.install(from.out, { CONTEXA_TEST_DEPENDENCY_CHECK: 'starter-missing' });
  assert.equal(result.code, 1, result.output);
  assert.match(result.stderr, /STARTER_UNAVAILABLE .*company repository.*ai\.ctxa:spring-boot-starter-contexa:/s);
  assert.doesNotMatch(result.stderr, /Maven Central/, 'there is no way to it from here');
  assert.deepEqual(await snapshotDirectory(to.project), before);
  assert.equal((await fs.readJson(localStatePath(to.sandbox))).vllm, null);
});

test('the services of an offline computer are never downloaded or built, and its model server reads local files only', () => {
  const adapter = { edition: 'a1a1a1a1a1a1', dir: '/models/a1a1a1a1a1a1', rank: 32 };
  const vllm = { port: 18100, tierSpec: catalog.tiers.vllm_gpu_8g, adapter };
  const services = more => yaml.load(local.renderCompose({
    postgresPort: 55432, ollamaPort: 51434, ollamaCpuPort: 52434, mail: { smtpPort: 51025, uiPort: 58025 }, vllm: { ...vllm, ...more },
  })).services;
  const offline = services({ offline: true });
  for (const [name, service] of Object.entries(offline)) assert.equal(service.pull_policy, 'never', name);
  assert.equal(offline.vllm.build, undefined);
  assert.deepEqual(offline.vllm.environment, { HF_HUB_OFFLINE: '1', VLLM_NO_USAGE_STATS: '1' });
  assert.equal(offline.vllm.command, services({}).vllm.command, 'the same model, commit and settings as with the internet');
  for (const [name, service] of Object.entries(services({}))) assert.equal(service.pull_policy, undefined, name);
});

test('a tier with a base model of its own is bundled and served with that one', () => {
  const tier = { ...catalog.tiers.vllm_gpu_8g, vllmPlugins: [], quantization: null, baseModel: 'example/base-4bit', baseRevision: 'c'.repeat(40) };
  const spec = local.modelServerSpec(tier);
  assert.deepEqual([spec.baseModel, spec.baseRevision], ['example/base-4bit', 'c'.repeat(40)]);
  assert.equal(local.serviceImages(spec)['model-server'], 'vllm/vllm-openai:v0.35.0');
  const { command } = yaml.load(local.renderCompose({ vllm: { port: 18100, tierSpec: tier } })).services.vllm;
  assert.match(command, new RegExp(`--model example/base-4bit --revision ${'c'.repeat(40)}`));
});
