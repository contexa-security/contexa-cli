'use strict';

// `contexa model install --edition enterprise`: an edition that is given on request. Which repository, commit and bytes is written in
// the program; the repository opens for the accounts that were let in. The servers of the test stand for Hugging Face and for its
// file storage, which is another address. What is tried here was tried on services that load models of others:
// https://research.jfrog.com/post/hf-commit-history-exposed-an-attackers-ai-infrastructure-testing-lab/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');

const catalog = require('../src/core/model-catalog.json');
const store = require('../src/core/model-store');
const { contexaHome, createGradleProject, localStatePath, snapshotDirectory } = require('./harness');
const {
  GPU_8G, PICKLE, active, adapterFiles, adapterFolder, computer, listen, mergedFiles, mergedFolder, modelsHome, sha256, tensorsFile, withCatalog, writeFiles,
} = require('./model-fixtures');

const REPOSITORY = 'example/contexa-on-request';
const COMMIT = 'e'.repeat(40);
const TOKEN = 'hf_test_not_a_real_token_1111';
const OTHER_TOKEN = 'hf_test_of_somebody_else';
const GPU_16G = JSON.stringify({ ...GPU_8G, nvidiaVramGb: 16 });
const hashes = files => Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)]));

// A repository that holds `files` at COMMIT and opens for `TOKEN` alone. `accounts`: what Hugging Face says of a token when it is asked whose it is.
async function gatedHub(t, files, accounts) {
  const asked = [];
  const storage = await listen(t, (request, response) => {
    asked.push({ at: 'storage', url: request.url, authorization: request.headers.authorization });
    response.end(files[request.url.slice(1)]);
  });
  const hub = await listen(t, (request, response) => {
    const token = String(request.headers.authorization).replace('Bearer ', '');
    asked.push({ at: 'hub', url: request.url, authorization: request.headers.authorization });
    if (request.url === '/api/whoami-v2') {
      const account = accounts[token];
      return account ? response.writeHead(account.status || 200).end(JSON.stringify(account)) : response.writeHead(401).end('{}');
    }
    const name = request.url.replace(`/${REPOSITORY}/resolve/${COMMIT}/`, '');
    if (token !== TOKEN) return response.writeHead(403).end();
    if (!files[name]) return response.writeHead(404).end();
    return response.writeHead(302, { location: `${storage.url}/${name}` }).end();
  });
  return { url: hub.url, asked };
}

const onRequest = (files, changes = {}) => ({ version: '9.9.9', repository: REPOSITORY, commit: COMMIT, files: hashes(files), ...changes });

async function applicant(t, files, { changes, accounts = { [TOKEN]: { name: 'let-in' } }, catalogChanges = {} } = {}) {
  const machine = await computer(t);
  const hub = await gatedHub(t, files, accounts);
  const known = withCatalog({ onRequest: { enterprise: onRequest(files, changes) }, ...catalogChanges });
  const env = { ...known, HF_ENDPOINT: hub.url, HF_TOKEN: TOKEN, CONTEXA_TEST_HARDWARE_PROBE: GPU_16G };
  const run = (args, more = {}) => machine.run(args, { ...env, ...more });
  const install = (more = {}) => run(['model', 'install', '--yes', '--edition', 'enterprise', '--dir', machine.project], more);
  const before = await snapshotDirectory(machine.project);
  // Nothing of the model, no service and no change of the project.
  const unchanged = async () => {
    assert.deepEqual(await snapshotDirectory(machine.project), before);
    assert.deepEqual(await fs.pathExists(modelsHome(machine.sandbox)) ? await snapshotDirectory(modelsHome(machine.sandbox)) : [], []);
    assert.equal(await fs.pathExists(localStatePath(machine.sandbox)), false);
  };
  return { ...machine, hub, run, install, unchanged };
}

async function textUnder(folder) {
  const parts = [];
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    const name = path.join(folder, entry.name);
    parts.push(entry.isDirectory() ? await textUnder(name) : await fs.readFile(name, 'latin1'));
  }
  return parts.join('\n');
}

test('the edition given on request is the one the program names; the token goes to Hugging Face only and is written nowhere', async t => {
  const files = adapterFiles('private');
  const machine = await applicant(t, files);
  const result = await machine.install();
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /Contexa Enterprise 4B 9\.9\.9 \(eeeeeeeeeeee\) is given on request.*https:\/\/huggingface\.co\/example\/contexa-on-request/);
  assert.match(result.stdout, /generative AI/);
  assert.deepEqual(await active(machine.sandbox), { current: COMMIT, previous: null });
  const record = await fs.readJson(path.join(modelsHome(machine.sandbox), COMMIT, 'model.json'));
  assert.deepEqual(record.origin, { type: 'request', repository: REPOSITORY, commit: COMMIT });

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

test('somebody who is not let in is told which of the ways in is missing, and nothing is installed', async t => {
  const machine = await applicant(t, adapterFiles('private'), {
    accounts: { [OTHER_TOKEN]: { name: 'kim-works' }, strange: { name: 'a\u001b[2Jb {0}' }, busy: { name: 'x', status: 500 } },
  });
  const none = await machine.install({ HF_TOKEN: undefined });
  assert.equal(none.code, 1, none.output);
  assert.match(none.stderr, /MODEL_ACCESS_SIGN_IN .*[\s\S]*Ask for access: https:\/\/huggingface\.co\/example\/contexa-on-request[\s\S]*Run contexa model install --edition enterprise again/);
  assert.deepEqual(machine.hub.asked, []);
  await machine.unchanged();

  for (const [token, expected] of [
    [OTHER_TOKEN, /MODEL_ACCESS_REFUSED The Hugging Face account kim-works.*HTTP 403.*signed in as kim-works/],
    ['ended', /MODEL_ACCESS_SIGN_IN_ENDED .*Sign in again/],
    ['busy', /MODEL_ACCESS_REFUSED Hugging Face does not give out the files .*HTTP 403/],
    ['strange', /MODEL_ACCESS_REFUSED Hugging Face does not give out the files .*HTTP 403/],
  ]) {
    const refused = await machine.install({ HF_TOKEN: token });
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.stderr, expected);
    assert.ok(!refused.output.includes(token === OTHER_TOKEN ? OTHER_TOKEN : 'never'), 'the token is not shown');
    await machine.unchanged();
  }
});

test('no mail and no file can name the model: the way a file did it is gone, and an edition nobody knows is refused', async t => {
  const machine = await applicant(t, adapterFiles('private'));
  const file = path.join(machine.sandbox.root, 'contexa-edition.json');
  await fs.writeJson(file, { release: { repository: 'somebody/else', commit: COMMIT, files: hashes(adapterFiles('of somebody else')) } });
  for (const args of [['--subscription', file], ['--edition', 'somebody/else'], ['--edition', file]]) {
    const refused = await machine.run(['model', 'install', '--yes', ...args, '--dir', machine.project]);
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.stderr, /unknown option '--subscription'|argument '.*' is invalid\. Allowed choices are community, enterprise/);
  }
  assert.deepEqual(machine.hub.asked, []);
  await machine.unchanged();
});

test('what the program itself names is whole for every computer, and nothing of it is taken back', () => {
  const { release, onRequest: requested, earlier, withdrawn } = catalog.adapter;
  for (const form of ['adapter', 'merged-4bit', 'gguf']) assert.equal(store.releaseSource(release, form).edition, release.commit);
  for (const [name, item] of Object.entries(requested)) {
    assert.deepEqual(['adapter', 'merged-4bit'].map(form => store.releaseSource(item, form).form), ['adapter', 'adapters-4bit'], name);
    assert.match(item.repository, /^contexa\//);
    assert.match(item.version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(store.releasedAs(item.commit), { edition: name, version: item.version });
    for (const part of ['files', 'agents', 'base4bit']) assert.ok(store.weightsOnRequest().has(Object.entries(item[part]).find(([file]) => file.endsWith('.safetensors'))[1]));
  }
  assert.deepEqual(store.releasedAs(release.commit), { edition: 'community', version: release.version });
  assert.equal(store.releasedAs('a'.repeat(40)), null);
  const current = [release, ...Object.values(requested)].map(item => item.commit);
  for (const commit of [...Object.keys(earlier), ...Object.keys(withdrawn)]) assert.match(commit, /^[0-9a-f]{40}$/);
  for (const commit of current) assert.ok(!Object.hasOwn(withdrawn, commit) && !Object.hasOwn(earlier, commit), commit);
  for (const reason of Object.values(withdrawn)) assert.ok(/\.$/.test(reason.en) && /\.$/.test(reason.ko), 'the reason is a sentence in both languages');
  // A version given on request keeps being known by its weights after the next one took its place.
  // Every form of an earlier release is listed too: a bundle of it is told from one that only says so.
  for (const [commit, item] of Object.entries(earlier)) {
    assert.match(item.version, /^\d+\.\d+\.\d+$/);
    assert.equal(store.releaseSource({ ...item, repository: 'contexa/any', commit }, 'adapter').edition, commit);
    const weights = ['files', 'agents', 'base4bit', 'merged4bit', 'gguf'].flatMap(part => Object.entries(item[part] || {})).filter(([name]) => /\.(?:safetensors|gguf)$/.test(name));
    assert.ok(weights.every(([, sha256]) => store.weightsOnRequest().has(sha256) === (item.edition !== 'community')), 'only what is given on request is kept from being published');
  }
});

test('an edition that was taken back is not installed, not gone back to and not carried to another computer, and its users are told', async t => {
  const files = adapterFiles('private');
  const machine = await applicant(t, files);
  assert.equal((await machine.install()).code, 0);
  const reason = 'It lets one kind of attack through.';
  const taken = withCatalog({ onRequest: { enterprise: onRequest(files) }, withdrawn: { [COMMIT]: { en: reason, ko: reason } } });

  const verify = await machine.run(['model', 'verify', '--dir', machine.project], taken);
  assert.match(verify.stdout, /Contexa took this edition back\. The reason: It lets one kind of attack through\./);
  assert.match(verify.stdout, /Install the current edition/);
  assert.match((await machine.run(['model', 'status', '--dir', machine.project], taken)).stdout, /! Contexa Enterprise 4B 9\.9\.9 \(eeeeeeeeeeee\): Contexa took this edition back/);

  assert.equal((await machine.run(['model', 'install', '--yes', '--adapter', await adapterFolder(machine.sandbox, 'after'), '--dir', machine.project])).code, 0);
  const before = await active(machine.sandbox);
  assert.equal(before.previous, COMMIT);
  const back = await machine.run(['model', 'rollback'], taken);
  assert.equal(back.code, 1, back.output);
  assert.match(back.stderr, /MODEL_WITHDRAWN .*9\.9\.9.*It lets one kind of attack through\./);
  assert.deepEqual(await active(machine.sandbox), before);

  machine.hub.asked.length = 0;
  const again = await machine.install(taken);
  assert.equal(again.code, 1, again.output);
  assert.match(again.stderr, /MODEL_WITHDRAWN/);
  assert.deepEqual(machine.hub.asked, [], 'it is not even asked for');
  assert.deepEqual(await active(machine.sandbox), before);
});

test('another project on the computer is set up with the edition that is in use', async t => {
  const machine = await applicant(t, adapterFiles('private'));
  assert.equal((await machine.install()).code, 0);
  const second = await createGradleProject(machine.sandbox.root, 'second-app');
  const init = await machine.run(['init', '--yes', '--provider', 'dedicated', '--dir', second]);
  assert.equal(init.code, 0, init.output);
  assert.equal((await active(machine.sandbox)).current, COMMIT);
});

test('a release that names a branch, leaves a checksum out or lists a file that can run code is refused before anything is asked for', async t => {
  const files = adapterFiles('private');
  for (const changes of [
    { commit: 'main' }, { files: { ...hashes(files), 'adapter_model.safetensors': '' } }, { files: { ...hashes(files), 'adapter_model.bin': sha256(PICKLE) } },
  ]) {
    const machine = await applicant(t, files, { changes });
    const refused = await machine.install();
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.stderr, /MODEL_RELEASE_INVALID/);
    assert.deepEqual(machine.hub.asked, []);
    await machine.unchanged();
  }
});

test('bytes that were exchanged after the check are not used: what is compared is the file that is kept', async t => {
  const files = adapterFiles('private');
  const machine = await applicant(t, files);
  // The repository says the same commit and the same name, and gives out something else.
  files['adapter_model.safetensors'] = tensorsFile('weights of somebody else');
  const exchanged = await machine.install();
  assert.equal(exchanged.code, 1, exchanged.output);
  assert.match(exchanged.stderr, /MODEL_HASH_MISMATCH .*adapter_model\.safetensors/);
  await machine.unchanged();
});

test('a pickle that has the name of a safetensors file is refused, also when its checksum is the one that was named', async t => {
  const machine = await applicant(t, { ...adapterFiles('private'), 'adapter_model.safetensors': PICKLE });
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
