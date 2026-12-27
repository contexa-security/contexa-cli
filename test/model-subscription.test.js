'use strict';

// `contexa model install --subscription`, and which files get into an edition at all. The servers of the test stand for Hugging
// Face and for its file storage, which is another address. What is tried here was tried on services that load models of others:
// https://research.jfrog.com/post/hf-commit-history-exposed-an-attackers-ai-infrastructure-testing-lab/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');

const { contexaHome, localStatePath, snapshotDirectory } = require('./harness');
const {
  GPU_8G, PICKLE, active, adapterFiles, adapterFolder, computer, listen, mergedFiles, mergedFolder, modelsHome, sha256, tensorsFile, writeFiles,
} = require('./model-fixtures');

const REPOSITORY = 'example/contexa-subscription';
const COMMIT = 'e'.repeat(40);
const TOKEN = 'hf_test_not_a_real_token_1111';
const GPU_16G = JSON.stringify({ ...GPU_8G, nvidiaVramGb: 16 });
const hashes = files => Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)]));

// A private repository that holds `files` at COMMIT and opens for `TOKEN` alone.
async function privateHub(t, files) {
  const asked = [];
  const storage = await listen(t, (request, response) => {
    asked.push({ at: 'storage', url: request.url, authorization: request.headers.authorization });
    response.end(files[request.url.slice(1)]);
  });
  const hub = await listen(t, (request, response) => {
    asked.push({ at: 'hub', url: request.url, authorization: request.headers.authorization });
    const name = request.url.replace(`/${REPOSITORY}/resolve/${COMMIT}/`, '');
    if (request.headers.authorization !== `Bearer ${TOKEN}`) response.writeHead(401).end();
    else if (!files[name]) response.writeHead(404).end();
    else response.writeHead(302, { location: `${storage.url}/${name}` }).end();
  });
  return { url: hub.url, asked };
}

async function subscriber(t, files, changes = {}) {
  const machine = await computer(t);
  const hub = await privateHub(t, files);
  const file = path.join(machine.sandbox.root, 'contexa-edition.json');
  await fs.writeJson(file, { release: { repository: REPOSITORY, commit: COMMIT, files: hashes(files), ...changes } });
  const install = (more = {}) => machine.run(['model', 'install', '--yes', '--subscription', file, '--dir', machine.project],
    { HF_ENDPOINT: hub.url, HF_TOKEN: TOKEN, CONTEXA_TEST_HARDWARE_PROBE: GPU_16G, ...more });
  const before = await snapshotDirectory(machine.project);
  // Nothing of the model, no service and no change of the project.
  const unchanged = async () => {
    assert.deepEqual(await snapshotDirectory(machine.project), before);
    assert.deepEqual(await fs.pathExists(modelsHome(machine.sandbox)) ? await snapshotDirectory(modelsHome(machine.sandbox)) : [], []);
    assert.equal(await fs.pathExists(localStatePath(machine.sandbox)), false);
  };
  return { ...machine, hub, file, install, unchanged };
}

async function textUnder(folder) {
  const parts = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const name = path.join(folder, entry.name);
    parts.push(entry.isDirectory() ? await textUnder(name) : await fs.readFile(name, 'latin1'));
  }
  return parts.join('\n');
}

test('the edition of a subscription is what its file names; the token goes to Hugging Face only and is written nowhere', async t => {
  const files = adapterFiles('private');
  const machine = await subscriber(t, files);
  const result = await machine.install();
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(await active(machine.sandbox), { current: COMMIT, previous: null });
  const record = await fs.readJson(path.join(modelsHome(machine.sandbox), COMMIT, 'model.json'));
  assert.deepEqual(record.origin, { type: 'subscription', repository: REPOSITORY, commit: COMMIT });

  const { asked } = machine.hub;
  assert.deepEqual(asked.filter(call => call.at === 'hub').map(call => call.url).sort(),
    Object.keys(files).map(name => `/${REPOSITORY}/resolve/${COMMIT}/${name}`).sort());
  assert.ok(asked.filter(call => call.at === 'hub').every(call => call.authorization === `Bearer ${TOKEN}`));
  assert.equal(asked.filter(call => call.at === 'storage').length, Object.keys(files).length);
  assert.ok(asked.filter(call => call.at === 'storage').every(call => call.authorization === undefined), 'the storage gets no token');
  assert.doesNotMatch(result.output, new RegExp(TOKEN));
  assert.doesNotMatch(await textUnder(contexaHome(machine.sandbox)), new RegExp(TOKEN));
  assert.doesNotMatch(await textUnder(machine.project), new RegExp(TOKEN));
});

test('without a token, or with one the repository does not open for, nothing is installed and the reason is told', async t => {
  const machine = await subscriber(t, adapterFiles('private'));
  const none = await machine.install({ HF_TOKEN: undefined });
  assert.equal(none.code, 1, none.output);
  assert.match(none.stderr, /MODEL_SUBSCRIPTION_TOKEN .*example\/contexa-subscription/);
  assert.deepEqual(machine.hub.asked, []);
  await machine.unchanged();

  const ended = await machine.install({ HF_TOKEN: 'hf_test_of_an_ended_one' });
  assert.equal(ended.code, 1, ended.output);
  assert.match(ended.stderr, /MODEL_SUBSCRIPTION_REFUSED .*HTTP 401/);
  assert.doesNotMatch(ended.output, /hf_test_of_an_ended_one/);
  await machine.unchanged();
});

test('a file that names a branch, leaves a checksum out or lists a file that can run code is refused before anything is asked for', async t => {
  const files = adapterFiles('private');
  for (const changes of [
    { commit: 'main' }, { files: { ...hashes(files), 'adapter_model.safetensors': '' } }, { files: { ...hashes(files), 'adapter_model.bin': sha256(PICKLE) } },
  ]) {
    const machine = await subscriber(t, files, changes);
    const refused = await machine.install();
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.stderr, /MODEL_RELEASE_INVALID/);
    assert.deepEqual(machine.hub.asked, []);
    await machine.unchanged();
  }
  const machine = await subscriber(t, files);
  await fs.writeJson(machine.file, { something: 'else' });
  assert.match((await machine.install()).stderr, /MODEL_SUBSCRIPTION_FILE .*contexa-edition\.json/);
});

test('bytes that were exchanged after the check are not used: what is compared is the file that is kept', async t => {
  const files = adapterFiles('private');
  const machine = await subscriber(t, files);
  // The repository says the same commit and the same name, and gives out something else.
  files['adapter_model.safetensors'] = tensorsFile('weights of somebody else');
  const exchanged = await machine.install();
  assert.equal(exchanged.code, 1, exchanged.output);
  assert.match(exchanged.stderr, /MODEL_HASH_MISMATCH .*adapter_model\.safetensors/);
  await machine.unchanged();
});

test('a pickle that has the name of a safetensors file is refused, also when its checksum is the one that was named', async t => {
  const machine = await subscriber(t, { ...adapterFiles('private'), 'adapter_model.safetensors': PICKLE });
  const named = await machine.install();
  assert.equal(named.code, 1, named.output);
  assert.match(named.stderr, /MODEL_FILE_NOT_TENSORS .*adapter_model\.safetensors/);
  await machine.unchanged();

  const tensors = tensorsFile('weights');
  const longer = Buffer.concat([tensors, PICKLE]);
  const header = Buffer.from(tensors);
  header.writeBigUInt64LE(BigInt(2 ** 40));
  for (const content of [PICKLE, longer, header, tensors.subarray(0, 40), Buffer.alloc(0)]) {
    const folder = await adapterFolder(machine.sandbox, 'local');
    await fs.writeFile(path.join(folder, 'adapter_model.safetensors'), content);
    const local = await machine.run(['model', 'install', '--yes', '--adapter', folder, '--dir', machine.project]);
    assert.equal(local.code, 1, local.output);
    assert.match(local.stderr, /MODEL_FILE_NOT_TENSORS/);
  }
  await machine.unchanged();
});

test('of a merged model only files that cannot run code reach the server', async t => {
  const machine = await computer(t);
  const folder = await mergedFolder(machine.sandbox, 'one');
  await writeFiles(folder, { 'pytorch_model.bin': PICKLE, 'training_args.pt': PICKLE, 'modeling_qwen3.py': Buffer.from('raise SystemExit') });
  const result = await machine.run(['model', 'install', '--yes', '--adapter', folder, '--dir', machine.project]);
  assert.equal(result.code, 0, result.output);
  const { current } = await active(machine.sandbox);
  assert.deepEqual((await fs.readdir(path.join(modelsHome(machine.sandbox), current))).sort(), [...Object.keys(mergedFiles('one')), 'model.json'].sort());
});
