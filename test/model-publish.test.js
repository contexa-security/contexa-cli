'use strict';

// `contexa model publish` against an HTTP server of the test that answers like Hugging Face and a second one that stands for its
// file storage. Nothing here reaches Hugging Face.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');

const {
  PICKLE, adapterFiles, adapterFolder, active, computer, listen, mergedFiles, mergedFolder, modelsHome, sha256, tensorsFile, withCatalog, writeFiles,
} = require('./model-fixtures');

const REPOSITORY = 'example/contexa-l1';
const COMMIT = 'd'.repeat(40);
const TOKEN = 'hf_test_not_a_real_token_0000';
const PART_BYTES = 1500;

// `existing`: { private } of a repository that is there; `mode(path)`: how Hugging Face wants a file; `refuse[path]`: { status, body }.
async function huggingFace(t, { existing = null, mode, refuse = {}, partsFrom = Infinity } = {}) {
  const calls = [];
  const stored = {};
  const modeOf = mode || (name => (/\.(safetensors|gguf)$/.test(name) ? 'lfs' : 'regular'));
  const read = (request, done) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => done(Buffer.concat(chunks)));
  };
  const storage = await listen(t, (request, response) => read(request, body => {
    calls.push({ server: 'storage', method: request.method, url: request.url, authorization: request.headers.authorization });
    const [, oid, part] = request.url.split('/');
    stored[oid] = stored[oid] || [];
    stored[oid][Number(part || 1) - 1] = body;
    response.setHeader('etag', `"etag-${part || 1}"`);
    response.end();
  }));
  const hub = await listen(t, (request, response) => read(request, body => {
    const text = body.toString();
    const call = { server: 'hub', method: request.method, url: request.url, authorization: request.headers.authorization, text };
    calls.push(call);
    const answer = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (refuse[request.url]) return answer(refuse[request.url].status, refuse[request.url].body);
    if (request.url === `/api/models/${REPOSITORY}`) return existing ? answer(200, { id: REPOSITORY, ...existing }) : answer(404, { error: 'Repository not found' });
    if (request.url === '/api/repos/create') return answer(200, { url: 'x', name: REPOSITORY, id: '0'.repeat(24) });
    if (request.url === `/api/models/${REPOSITORY}/preupload/main`) {
      return answer(200, { commitOid: '0'.repeat(40), files: JSON.parse(text).files.map(file => ({ path: file.path, uploadMode: modeOf(file.path), shouldIgnore: false })) });
    }
    if (request.url === `/${REPOSITORY}.git/info/lfs/objects/batch`) {
      return answer(200, {
        transfer: 'multipart',
        objects: JSON.parse(text).objects.map(({ oid, size }) => {
          if (size < partsFrom) return { oid, size, actions: { upload: { href: `${storage.url}/${oid}` }, verify: { href: `${hub.url}/verify` } } };
          const parts = Array.from({ length: Math.ceil(size / PART_BYTES) }, (_, index) => [String(index + 1).padStart(5, '0'), `${storage.url}/${oid}/${index + 1}`]);
          return { oid, size, actions: { upload: { href: `${hub.url}/complete`, header: { chunk_size: String(PART_BYTES), ...Object.fromEntries(parts) } } } };
        }),
      });
    }
    if (['/verify', '/complete'].includes(request.url)) return answer(200, {});
    if (request.url === `/api/models/${REPOSITORY}/commit/main`) {
      return answer(200, { success: true, commitOid: COMMIT, commitUrl: `https://huggingface.co/${REPOSITORY}/commit/${COMMIT}`, hookOutput: '' });
    }
    return answer(404, { error: `unexpected ${request.url}` });
  }));
  return {
    ...hub,
    calls,
    to: url => calls.filter(call => call.url === url),
    content: oid => stored[oid] && Buffer.concat(stored[oid]),
    commit: () => calls.filter(call => call.url.endsWith('/commit/main')).map(call => call.text.trim().split('\n').map(line => JSON.parse(line)))[0],
  };
}

async function publisher(t) {
  const machine = await computer(t);
  const { sandbox } = machine;
  const card = path.join(sandbox.root, 'card.md');
  await fs.writeFile(card, '---\nlicense: apache-2.0\n---\n# The Contexa model\n');
  const publish = (hub, args = [], more = {}) => machine.run(['model', 'publish', '--repo', REPOSITORY, ...args],
    { HF_ENDPOINT: hub.url, HF_TOKEN: TOKEN, ...more });
  return { ...machine, card, adapter: await adapterFolder(sandbox, 'one'), publish };
}

function withoutToken(result) {
  assert.doesNotMatch(result.output, new RegExp(TOKEN), 'the token is not on the screen');
  return result;
}

test('publish uploads the adapter, the card and what else is given, and prints the release the catalog takes', async t => {
  const { sandbox, card, adapter, publish } = await publisher(t);
  const hub = await huggingFace(t, { partsFrom: 4000 });
  const given = {
    merged: { 'config.json': Buffer.from('{}'), 'model.safetensors': tensorsFile('merged '.repeat(600)), '.cache/x': Buffer.from('no') },
    report: { 'gate.md': Buffer.from('# Results'), 'runs/one.json': Buffer.from('{"ok":true}') },
    gguf: { 'contexa-l1-q4.gguf': Buffer.from('gguf '.repeat(50)) },
  };
  for (const [name, files] of Object.entries(given)) await writeFiles(path.join(sandbox.root, name), files);
  const result = withoutToken(await publish(hub, ['--yes', '--adapter', adapter, '--card', card,
    '--merged-4bit', await mergedFolder(sandbox, 'one'), '--merged', path.join(sandbox.root, 'merged'), '--gguf', path.join(sandbox.root, 'gguf', 'contexa-l1-q4.gguf'),
    '--report', path.join(sandbox.root, 'report')]));
  assert.equal(result.code, 0, result.output);

  const files = adapterFiles('one');
  const merged4bit = mergedFiles('one');
  const expected = {
    'README.md': await fs.readFile(card),
    ...files,
    ...Object.fromEntries(Object.entries(merged4bit).map(([name, data]) => [`merged-4bit/${name}`, data])),
    'merged/config.json': given.merged['config.json'],
    'merged/model.safetensors': given.merged['model.safetensors'],
    'gguf/contexa-l1-q4.gguf': given.gguf['contexa-l1-q4.gguf'],
    'report/gate.md': given.report['gate.md'],
    'report/runs/one.json': given.report['runs/one.json'],
  };
  const [header, ...operations] = hub.commit();
  assert.equal(header.key, 'header');
  assert.ok(header.value.summary);
  assert.deepEqual(operations.map(item => item.value.path).sort(), Object.keys(expected).sort());
  for (const { key, value } of operations) {
    const data = expected[value.path];
    if (/\.(safetensors|gguf)$/.test(value.path)) {
      assert.deepEqual({ key, value }, { key: 'lfsFile', value: { path: value.path, algo: 'sha256', oid: sha256(data), size: data.length } });
      assert.deepEqual(hub.content(value.oid), data, `${value.path} arrived whole`);
    } else {
      assert.deepEqual({ key, value }, { key: 'file', value: { path: value.path, encoding: 'base64', content: data.toString('base64') } });
    }
    assert.match(result.stdout, new RegExp(`${sha256(data)}`), `the sha256 of ${value.path} is shown`);
  }
  const parts = hub.to('/complete').map(call => JSON.parse(call.text)).find(call => call.oid === sha256(expected['merged/model.safetensors']));
  assert.deepEqual(parts, {
    oid: sha256(expected['merged/model.safetensors']),
    parts: [1, 2, 3].map(number => ({ partNumber: number, etag: `"etag-${number}"` })),
  });
  assert.deepEqual(JSON.parse(hub.to('/api/repos/create')[0].text), { type: 'model', organization: 'example', name: 'contexa-l1', private: false });

  for (const call of hub.calls) {
    if (call.server === 'storage' || call.url === '/complete') assert.equal(call.authorization, undefined, 'the storage gets no token');
    else assert.equal(call.authorization, `Bearer ${TOKEN}`, call.url);
  }
  const { release } = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'), result.stdout.lastIndexOf('}') + 1));
  assert.deepEqual(release, {
    repository: REPOSITORY,
    commit: COMMIT,
    files: Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)])),
    merged4bit: Object.fromEntries(Object.entries(merged4bit).map(([name, data]) => [name, sha256(data)])),
    gguf: { 'contexa-l1-q4.gguf': sha256(given.gguf['contexa-l1-q4.gguf']) },
  });
  const { releaseSource } = require('../src/core/model-store');
  for (const form of ['adapter', 'merged-4bit', 'gguf']) assert.equal(releaseSource(release, form).edition, COMMIT, `install takes this release as it is (${form})`);
});

test('publish takes the installed edition when no adapter is named, and reads the token Hugging Face\'s tools saved', async t => {
  const machine = await publisher(t);
  const { sandbox, card, adapter, project, publish } = machine;
  const hub = await huggingFace(t, { existing: { private: true } });
  const saved = { HF_TOKEN: undefined };
  const none = withoutToken(await publish(hub, ['--yes', '--card', card, '--adapter', adapter], saved));
  assert.equal(none.code, 1, none.output);
  assert.match(none.stderr, /MODEL_TOKEN_MISSING .*HF_TOKEN/);
  await fs.outputFile(path.join(sandbox.home, '.cache', 'huggingface', 'token'), `${TOKEN}\n`);

  const missing = await publish(hub, ['--yes', '--card', card], saved);
  assert.equal(missing.code, 1, missing.output);
  assert.match(missing.stderr, /MODEL_NOT_INSTALLED .*--adapter/);
  assert.deepEqual(hub.calls, [], 'Hugging Face was not asked for anything yet');

  assert.equal((await machine.run(['model', 'install', '--yes', '--adapter', adapter, '--dir', project])).code, 0);
  const result = withoutToken(await publish(hub, ['--yes', '--card', card, '--private'], saved));
  assert.equal(result.code, 0, result.output);
  assert.match(hub.commit()[0].value.summary, new RegExp((await active(sandbox)).current));
  assert.deepEqual(hub.to('/api/repos/create'), [], 'the repository is there');
  assert.equal(hub.calls[0].authorization, `Bearer ${TOKEN}`);
});

test('publish stops before anything is sent without a card, and before anything is uploaded when it was not agreed to', async t => {
  const { sandbox, card, adapter, publish } = await publisher(t);
  const hub = await huggingFace(t);
  const without = await publish(hub, ['--yes', '--adapter', adapter]);
  assert.equal(without.code, 1, without.output);
  assert.match(without.stderr, /MODEL_CARD_REQUIRED .*--card/);
  const empty = path.join(sandbox.root, 'empty.md');
  await fs.writeFile(empty, '\n');
  assert.match((await publish(hub, ['--yes', '--adapter', adapter, '--card', empty])).stderr, /MODEL_CARD_REQUIRED/);
  assert.match((await publish(hub, ['--yes', '--adapter', adapter, '--card', card, '--report', path.join(sandbox.root, 'gone')])).stderr,
    /MODEL_FILES_MISSING .*gone/);
  assert.deepEqual(hub.calls, []);

  const asked = withoutToken(await publish(hub, ['--adapter', adapter, '--card', card]));
  assert.equal(asked.code, 1, asked.output);
  assert.match(asked.stdout, /https?:\/\/\S+\/example\/contexa-l1/, 'where it goes');
  assert.match(asked.stdout, /visible to everyone/);
  for (const name of ['README.md', 'adapter_config.json', 'adapter_model.safetensors']) assert.ok(asked.stdout.includes(name), name);
  assert.match(asked.stderr, /MODEL_PUBLISH_NOT_CONFIRMED .*--yes/);
  assert.deepEqual(hub.calls.map(call => call.method), ['GET'], 'it was only looked at');
});

test('publish does not put a private model into a public repository, nor into one it cannot upload to', async t => {
  const { card, adapter, publish } = await publisher(t);
  const open = await huggingFace(t, { existing: { private: false } });
  const exposed = await publish(open, ['--yes', '--private', '--adapter', adapter, '--card', card]);
  assert.equal(exposed.code, 1, exposed.output);
  assert.match(exposed.stderr, /MODEL_REPOSITORY_PUBLIC/);
  assert.deepEqual(open.calls.map(call => call.method), ['GET']);

  const xet = await huggingFace(t, { existing: { private: true }, mode: name => (/safetensors$/.test(name) ? 'xet' : 'regular') });
  const unsupported = await publish(xet, ['--yes', '--adapter', adapter, '--card', card]);
  assert.equal(unsupported.code, 1, unsupported.output);
  assert.match(unsupported.stderr, /MODEL_REPOSITORY_UNSUPPORTED/);
  assert.equal(xet.commit(), undefined);

  const wrong = await publish(xet, ['--yes', '--adapter', adapter, '--card', card, '--repo', 'no-owner']);
  assert.match(wrong.stderr, /MODEL_REPOSITORY_INVALID/);
});

test('what Hugging Face refuses is told without the token, and nothing is committed', async t => {
  const { card, adapter, publish } = await publisher(t);
  const denied = await huggingFace(t, { refuse: { [`/api/models/${REPOSITORY}`]: { status: 401, body: { error: `Invalid credentials ${TOKEN}` } } } });
  const refused = withoutToken(await publish(denied, ['--yes', '--adapter', adapter, '--card', card]));
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.stderr, /MODEL_TOKEN_REFUSED .*401/);

  const commitUrl = `/api/models/${REPOSITORY}/commit/main`;
  const invalid = await huggingFace(t, { existing: { private: true }, refuse: { [commitUrl]: { status: 400, body: { error: 'Invalid metadata in README.md' } } } });
  const failed = withoutToken(await publish(invalid, ['--yes', '--adapter', adapter, '--card', card]));
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.stderr, /MODEL_PUBLISH_FAILED .*Invalid metadata in README\.md/);
  assert.doesNotMatch(failed.stdout, /"commit"/);
});

test('publish names both folders when only the merged model is installed, and takes no other folder for it', async t => {
  const machine = await publisher(t);
  const { sandbox, card, adapter, project, publish } = machine;
  const hub = await huggingFace(t);
  const installed = await machine.run(['model', 'install', '--yes', '--adapter', await mergedFolder(sandbox, 'one'), '--dir', project]);
  assert.equal(installed.code, 0, installed.output);
  const alone = withoutToken(await publish(hub, ['--yes', '--card', card]));
  assert.equal(alone.code, 1, alone.output);
  assert.match(alone.stderr, /MODEL_ADAPTER_REQUIRED .*--adapter .*--merged-4bit/);
  const swapped = withoutToken(await publish(hub, ['--yes', '--card', card, '--adapter', adapter, '--merged-4bit', adapter]));
  assert.equal(swapped.code, 1, swapped.output);
  assert.match(swapped.stderr, /MODEL_ADAPTER_UNFIT/);
  assert.equal(hub.commit(), undefined, 'nothing was uploaded');
});

test('a model that was given on request is not uploaded: as installed, as a copy, beside another model, or into a private repository', async t => {
  const { sandbox, card, adapter, project, run } = await publisher(t);
  const commit = 'f'.repeat(40);
  const under = (folder, files) => Object.fromEntries(Object.entries(files).map(([name, data]) => [`${folder}/${name}`, data]));
  const files = { ...adapterFiles('people'), ...under('agents', adapterFiles('agents')), ...under('base', mergedFiles('base')) };
  const part = folder => Object.fromEntries(Object.entries(files).filter(([name]) => path.posix.dirname(name) === folder).map(([name, data]) => [path.posix.basename(name), sha256(data)]));
  const known = withCatalog({ onRequest: { enterprise: { version: '9.9.9', repository: 'example/on-request', commit, files: part('.'), agents: part('agents'), base4bit: part('base') } } });
  const source = await listen(t, (request, response) => {
    const data = files[request.url.replace(`/example/on-request/resolve/${commit}/`, '')];
    if (data) response.end(data);
    else response.writeHead(404).end();
  });
  const installed = await run(['model', 'install', '--yes', '--edition', 'enterprise', '--dir', project], { ...known, HF_ENDPOINT: source.url, HF_TOKEN: TOKEN });
  assert.equal(installed.code, 0, installed.output);

  const hub = await huggingFace(t);
  const publish = args => run(['model', 'publish', '--yes', '--card', card, '--repo', REPOSITORY, ...args], { ...known, HF_ENDPOINT: hub.url, HF_TOKEN: TOKEN });
  const home = path.join(modelsHome(sandbox), commit);
  const copy = path.join(sandbox.root, 'my-own-model');
  await fs.copy(home, copy);
  await fs.remove(path.join(copy, 'model.json'));
  const agentsOnly = path.join(sandbox.root, 'renamed');
  await fs.copy(path.join(home, 'agents'), agentsOnly);
  const weights = path.join(sandbox.root, 'somewhere');
  await writeFiles(weights, { 'config.json': Buffer.from('{}'), 'part-1.safetensors': files['base/model.safetensors'] });
  for (const [name, args] of Object.entries({
    installed: [], private: ['--private'], copy: ['--adapter', copy], agentsOnly: ['--adapter', agentsOnly], beside: ['--adapter', adapter, '--merged', weights],
    report: ['--adapter', adapter, '--report', weights],
  })) {
    const refused = withoutToken(await publish(args));
    assert.equal(refused.code, 1, `${name}: ${refused.output}`);
    assert.match(refused.stderr, /MODEL_PUBLISH_ON_REQUEST .*Nothing was uploaded/, name);
  }
  assert.deepEqual(hub.calls, [], 'Hugging Face was not asked for anything');
  const own = await publish(['--adapter', adapter]);
  assert.equal(own.code, 0, own.output);
});

test('publish puts nothing before others that runs code when it is read, whatever its name says', async t => {
  const { sandbox, card, adapter, publish } = await publisher(t);
  const hub = await huggingFace(t);
  const merged = path.join(sandbox.root, 'merged');
  await writeFiles(merged, { 'config.json': Buffer.from('{}'), 'pytorch_model.bin': PICKLE });
  const named = withoutToken(await publish(hub, ['--yes', '--card', card, '--adapter', adapter, '--merged', merged]));
  assert.equal(named.code, 1, named.output);
  assert.match(named.stderr, /MODEL_PUBLISH_RUNS_CODE .*merged\/pytorch_model\.bin/);

  await fs.remove(path.join(merged, 'pytorch_model.bin'));
  await writeFiles(merged, { 'model.safetensors': PICKLE });
  const disguised = withoutToken(await publish(hub, ['--yes', '--card', card, '--adapter', adapter, '--merged', merged]));
  assert.equal(disguised.code, 1, disguised.output);
  assert.match(disguised.stderr, /MODEL_FILE_NOT_TENSORS .*model\.safetensors/);
  assert.deepEqual(hub.calls, [], 'Hugging Face was not asked for anything');
});
