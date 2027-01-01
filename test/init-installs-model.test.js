'use strict';

// The Contexa model chosen in the question of `contexa init` before it is on this computer: init installs the published edition
// itself. The questions are answered in this process; the release comes from a server of the test, and Docker is a fake.

process.env.CONTEXA_LANG = 'en';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const inquirer = require('inquirer');
const yaml = require('js-yaml');

const { executeInit } = require('../src/core/init-application');
const { catalog } = require('../src/core/hardware-probe');
const { localStatePath, snapshotDirectory } = require('./harness');
const { active, adapterFiles, computer, listen, mergedFiles, modelsHome, sha256 } = require('./model-fixtures');

const COMMIT = 'c'.repeat(40);
const hashes = files => Object.fromEntries(Object.entries(files).map(([name, data]) => [name, sha256(data)]));

// A computer that can run the model and has none, and what `contexa init` asks there, with the answers of the test.
async function newComputer(t, more = {}) {
  const machine = await computer(t);
  const files = mergedFiles('published');
  const asked = [];
  const hub = await listen(t, (request, response) => {
    asked.push(request.url);
    const name = path.posix.basename(request.url);
    if (request.url === `/example/contexa/resolve/${COMMIT}/merged-4bit/${name}` && files[name]) response.end(files[name]);
    else response.writeHead(404).end();
  });
  const saved = {
    env: { ...process.env }, release: catalog.adapter.release, prompt: inquirer.prompt, input: process.stdin.isTTY, output: process.stdout.isTTY,
  };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
    catalog.adapter.release = saved.release;
    inquirer.prompt = saved.prompt;
    process.stdin.isTTY = saved.input;
    process.stdout.isTTY = saved.output;
  });
  for (const [key, value] of Object.entries(machine.env({ HF_ENDPOINT: hub.url, ...more }))) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  catalog.adapter.release = {
    repository: 'example/contexa', commit: COMMIT, files: hashes(adapterFiles('published')), merged4bit: hashes(files),
  };
  process.stdin.isTTY = true;
  process.stdout.isTTY = true;
  const questions = [];
  const run = (dir, answers) => {
    inquirer.prompt = async list => Object.fromEntries(list.map(question => {
      questions.push(question.name);
      if (!(question.name in answers)) throw new Error(`unexpected question: ${question.name}`);
      return [question.name, answers[question.name]];
    }));
    return executeInit({ dir });
  };
  return { ...machine, asked, files, questions, run };
}

test('an empty folder is set up with the Contexa model by one contexa init', async t => {
  const machine = await newComputer(t);
  const dir = path.join(machine.sandbox.root, 'empty-folder');
  await fs.ensureDir(dir);
  const done = await machine.run(dir, { where: 'sample', mode: 'full', model: 'dedicated', proceed: true, run: false });

  assert.deepEqual(machine.questions, ['where', 'mode', 'model', 'proceed', 'run'], 'the application is offered to be started at the end');
  assert.equal(machine.asked.length, Object.keys(machine.files).length, 'the edition in the form of this computer, and nothing else');
  assert.deepEqual(await active(machine.sandbox), { current: COMMIT, previous: null });
  assert.equal((await fs.readJson(localStatePath(machine.sandbox))).vllm.adapter.edition, COMMIT);
  const settings = yaml.load(await fs.readFile(path.join(done.project.projectDir, 'src', 'main', 'resources', 'config', 'application.yml'), 'utf8'));
  assert.equal(settings.contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.equal(settings.contexa.llm.embedding.ollama.model, 'bge-m3', 'the embedding model that goes with it');
});

test('nothing is downloaded before the plan is agreed to', async t => {
  const machine = await newComputer(t);
  const before = await snapshotDirectory(machine.project);
  await machine.run(machine.project, { mode: 'sandbox', model: 'dedicated', proceed: false });
  assert.deepEqual(machine.asked, []);
  assert.deepEqual(await snapshotDirectory(modelsHome(machine.sandbox)), []);
  assert.deepEqual(await snapshotDirectory(machine.project), before);
});

test('a later step that fails takes the model, its server and the changes to the project out again', async t => {
  const machine = await newComputer(t, { CONTEXA_TEST_DEPENDENCY_CHECK: 'starter-missing' });
  const before = await snapshotDirectory(machine.project);
  await assert.rejects(machine.run(machine.project, { mode: 'sandbox', model: 'dedicated', proceed: true }), { code: 'STARTER_UNAVAILABLE' });
  assert.ok(machine.asked.length > 0);
  assert.deepEqual((await snapshotDirectory(modelsHome(machine.sandbox))).filter(item => item.path !== 'active.json'), []);
  assert.equal((await fs.readJson(localStatePath(machine.sandbox))).vllm, null);
  assert.deepEqual(await snapshotDirectory(machine.project), before);
});
