'use strict';

// The edition of a Mac: one GGUF file that Ollama runs. Ollama is a small HTTP server of the test; the local services are the fake
// ones.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('fs-extra');
const path = require('node:path');
const yaml = require('js-yaml');

const { COMPUTER_WITHOUT_CARD, localStatePath, snapshotDirectory } = require('./harness');
const { GPU_8G, active, computer, listen, modelsHome, sha256, writeFiles } = require('./model-fixtures');

const { ggufValues } = require('../src/core/gguf');
const { modelFileOf, serveFile } = require('../src/core/ollama');
const store = require('../src/core/model-store');

const MAC = { ...COMPUTER_WITHOUT_CARD, platform: 'darwin', arch: 'arm64', isAppleSilicon: true, hostRamGb: 24, dockerVmRamGb: 8 };
const FILE = 'contexa-l1-Q4_K_M.gguf';
const CONFIG_FILE = path.join('src', 'main', 'resources', 'config', 'application.yml');

const u32 = value => { const data = Buffer.alloc(4); data.writeUInt32LE(value); return data; };
const u64 = value => { const data = Buffer.alloc(8); data.writeBigUInt64LE(BigInt(value)); return data; };
const text = value => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value)]);

// A GGUF file as far as its values go: strings, numbers and lists of strings.
function ggufFile(seed, values = {}) {
  const all = {
    'general.architecture': 'qwen3', 'general.tags': ['security'], 'qwen3.block_count': 36, 'qwen3.embedding_length': 2560,
    'general.name': seed, ...values,
  };
  const parts = Object.entries(all).map(([name, value]) => {
    if (Array.isArray(value)) return Buffer.concat([text(name), u32(9), u32(8), u64(value.length), ...value.map(text)]);
    return Buffer.concat([text(name), u32(typeof value === 'number' ? 4 : 8), typeof value === 'number' ? u32(value) : text(value)]);
  });
  return Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(parts.length), ...parts, Buffer.from(`weights of ${seed}`)]);
}

const ggufFolder = (sandbox, seed, values) => writeFiles(path.join(sandbox.root, `gguf-${seed}`), { [FILE]: ggufFile(seed, values), 'README.md': Buffer.from('#') });
const install = (machine, args, hardware = MAC, more = {}) => machine.run(
  ['model', 'install', '--yes', '--dir', machine.project, ...args], { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(hardware), ...more },
);

// An Ollama that keeps files by their sha256 and models by their name.
async function ollama(t, { models = {} } = {}) {
  const calls = [];
  const blobs = {};
  const templates = {};
  const server = await listen(t, (request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      calls.push(`${request.method} ${request.url}`);
      const answer = (status, value = {}) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      const blob = /^\/api\/blobs\/sha256:([0-9a-f]{64})$/.exec(request.url);
      if (blob && request.method === 'HEAD') return response.writeHead(blobs[blob[1]] ? 200 : 404).end();
      if (blob) {
        if (sha256(body) !== blob[1]) return answer(400, { error: 'digest mismatch' });
        blobs[blob[1]] = body;
        return answer(201);
      }
      if (request.url === '/api/show') {
        const model = models[JSON.parse(body).model];
        return model ? answer(200, { modelfile: `# Modelfile\nFROM /root/.ollama/models/blobs/sha256-${model}\nTEMPLATE x\n` }) : answer(404, { error: 'not found' });
      }
      if (request.url === '/api/create') {
        const { model, files, template } = JSON.parse(body);
        templates[model] = template;
        const [digest] = Object.values(files).map(value => value.replace('sha256:', ''));
        if (!blobs[digest]) return answer(400, { error: 'no such file' });
        models[model] = digest;
        return answer(200, { status: 'success' });
      }
      if (request.url === '/v1/chat/completions') return answer(200, { choices: [{ message: { role: 'assistant', content: '{"status":"ready"}' } }] });
      return answer(404);
    });
  });
  return { ...server, calls, models, templates };
}

test('a GGUF file tells the kind and size of its model; another file tells nothing', async t => {
  const machine = await computer(t);
  const file = path.join(await ggufFolder(machine.sandbox, 'one'), FILE);
  assert.deepEqual(await ggufValues(file), {
    'general.architecture': 'qwen3', 'qwen3.block_count': 36, 'qwen3.embedding_length': 2560, 'general.name': 'one',
  });
  assert.equal(await ggufValues(path.join(path.dirname(file), 'README.md')), null);
});

test('Ollama is given the file once, and another file under the same name replaces the model', async t => {
  const machine = await computer(t);
  const server = await ollama(t);
  const file = async seed => path.join(await ggufFolder(machine.sandbox, seed), FILE);
  const [one, two] = [await file('one'), await file('two')];
  const hash = async name => sha256(await fs.readFile(name));

  assert.equal(await modelFileOf(server.url, 'contexa-l1'), null);
  await serveFile(server.url, 'contexa-l1', one, await hash(one));
  assert.equal(await modelFileOf(server.url, 'contexa-l1'), await hash(one));
  assert.equal(server.templates['contexa-l1'], '{{ range .Messages }}<|im_start|>{{ .Role }}\n{{ .Content }}<|im_end|>\n{{ end }}<|im_start|>assistant\n',
    'Ollama is told how the messages are written; a version that does not know the file would leave the system prompt out');
  server.calls.length = 0;
  await serveFile(server.url, 'contexa-l1', one, await hash(one));
  assert.deepEqual(server.calls, ['POST /api/show'], 'what runs already is left alone');
  await serveFile(server.url, 'contexa-l1', two, await hash(two));
  assert.equal(server.models['contexa-l1'], await hash(two));
  server.calls.length = 0;
  await serveFile(server.url, 'contexa-l1', one, await hash(one));
  assert.ok(!server.calls.some(call => call.startsWith('POST /api/blobs')), 'a file Ollama still has is not sent again');
  await assert.rejects(serveFile(server.url, 'contexa-l1', two, crypto.randomBytes(32).toString('hex')), /Ollama refused the file/);
});

test('on a Mac install takes a GGUF file, says that its speed is not known, and verify asks Ollama for it', async t => {
  const machine = await computer(t);
  const { sandbox, project } = machine;
  const result = await install(machine, ['--adapter', await ggufFolder(sandbox, 'one')]);
  assert.equal(result.code, 0, result.output);
  assert.match(result.stdout, /How fast it decides on a Mac has not been measured/);
  assert.doesNotMatch(result.stdout, /decides on the processor/);
  assert.doesNotMatch(result.stdout, /model server in Docker/);
  assert.doesNotMatch(result.stdout, /models already available: contexa-l1|downloads? .*contexa-l1/, 'it comes from the file and is not there yet');

  const { current } = await active(sandbox);
  const record = await fs.readJson(path.join(modelsHome(sandbox), current, 'model.json'));
  assert.equal(record.form, 'gguf');
  assert.deepEqual(Object.keys(record.files), [FILE]);
  const settings = yaml.load(await fs.readFile(path.join(project, CONFIG_FILE), 'utf8')).contexa;
  assert.equal(settings.llm.chat.ollama.model, 'contexa-l1');
  assert.equal(settings.security.zerotrust.mode, 'SHADOW');
  const state = await fs.readJson(localStatePath(sandbox));
  assert.ok(!state.vllm, 'no model server for a graphics card');

  const server = await ollama(t, { models: { 'contexa-l1': record.files[FILE].sha256 } });
  state.ollama = { mode: 'native', port: server.port };
  await fs.writeJson(localStatePath(sandbox), state);
  const env = { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(MAC), CONTEXA_OLLAMA_BASE_URL: server.url };
  const good = await machine.run(['model', 'verify', '--dir', project], env);
  assert.equal(good.code, 0, good.output);
  server.models['contexa-l1'] = 'f'.repeat(64);
  const other = await machine.run(['model', 'verify', '--dir', project], env);
  assert.equal(other.code, 1, other.output);
  assert.match(other.output, /does not run the installed edition as contexa-l1/);

  const second = await install(machine, ['--adapter', await ggufFolder(sandbox, 'two')], MAC, { CONTEXA_OLLAMA_BASE_URL: server.url });
  assert.equal(second.code, 0, second.output);
  assert.equal((await active(sandbox)).previous, current);
  const back = await machine.run(['model', 'rollback'], env);
  assert.equal(back.code, 0, back.output);
  assert.equal((await active(sandbox)).current, current);

  const bundle = await machine.run(['model', 'bundle', '--out', path.join(sandbox.root, 'usb')], env);
  assert.equal(bundle.code, 1, bundle.output);
  assert.match(bundle.stderr, /MODEL_BUNDLE_NEEDS_CARD/);
  assert.equal(await fs.pathExists(path.join(sandbox.root, 'usb')), false);
});

test('a GGUF file is refused on a computer with a card, when it is of another model, and when there are two of them', async t => {
  const machine = await computer(t);
  const { sandbox } = machine;
  const one = await ggufFolder(sandbox, 'one');
  const other = await ggufFolder(sandbox, 'other', { 'qwen3.block_count': 28 });
  const two = await ggufFolder(sandbox, 'two');
  await fs.copy(path.join(two, FILE), path.join(two, 'contexa-l1-Q8_0.gguf'));
  const before = await snapshotDirectory(sandbox.root);
  const refused = async (folder, code, hardware) => {
    const result = await install(machine, ['--adapter', folder], hardware);
    assert.equal(result.code, 1, result.output);
    assert.match(result.stderr, new RegExp(code));
  };
  await refused(one, 'MODEL_FILE_FOR_ANOTHER_COMPUTER', GPU_8G);
  await refused(one, 'MODEL_FILE_FOR_ANOTHER_COMPUTER', { ...GPU_8G, dockerNvidiaRuntime: false });
  await refused(other, 'MODEL_ADAPTER_UNFIT');
  await refused(two, 'MODEL_ADAPTER_UNFIT');
  await refused(one, 'MODEL_COMPUTER_NOT_READY', { ...MAC, hostRamGb: 8 });
  await refused(one, 'commercial model: contexa init --provider openai', COMPUTER_WITHOUT_CARD);
  assert.deepEqual(await snapshotDirectory(sandbox.root), before);
});

test('of a published edition a Mac downloads the GGUF file; a computer that is no Mac is told what it needs instead', async t => {
  const commit = 'b'.repeat(40);
  const data = ggufFile('published');
  const asked = [];
  const hub = await listen(t, (request, response) => {
    asked.push(request.url);
    if (request.url === `/example/contexa/resolve/${commit}/gguf/${FILE}`) response.end(data);
    else response.writeHead(404).end();
  });
  const release = {
    repository: 'example/contexa', commit, files: { 'adapter_config.json': 'c'.repeat(64), 'adapter_model.safetensors': 'd'.repeat(64) },
    gguf: { [FILE]: sha256(data) },
  };
  const { runInstall } = require('../src/commands/model');
  const machine = await computer(t);
  const saved = { ...process.env };
  const restore = () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  };
  t.after(restore);
  const run = async hardware => {
    for (const [key, value] of Object.entries(machine.env({ HF_ENDPOINT: hub.url, CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(hardware) }))) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await runInstall({ dir: machine.project, yes: true }, release);
  };
  await assert.rejects(run({ ...GPU_8G, dockerNvidiaRuntime: false }),
    error => error.code === 'MODEL_COMPUTER_NOT_READY' && error.hintKey === 'models.hint.again');
  await assert.rejects(run(COMPUTER_WITHOUT_CARD),
    error => error.code === 'MODEL_COMPUTER_NOT_READY' && error.hintKey === 'models.hint.noCard');
  assert.deepEqual(asked, [], 'nothing is downloaded for a processor');
  await run(MAC);
  assert.deepEqual(asked, [`/example/contexa/resolve/${commit}/gguf/${FILE}`]);
  assert.equal((await fs.readJson(path.join(modelsHome(machine.sandbox), commit, 'model.json'))).form, 'gguf');
  assert.throws(() => store.releaseSource({ ...release, gguf: { 'a.gguf': 'e'.repeat(64), 'b.gguf': 'e'.repeat(64) } }, 'gguf'),
    error => error.code === 'MODEL_RELEASE_INVALID', 'one file, or it is not said which');
});
