'use strict';

// The model question on a computer that does or does not meet the dedicated sLLM requirements, answered through the
// real inquirer prompt, and a later `contexa init --yes` of a project that was set up with the dedicated model.

process.env.CONTEXA_LANG = 'en';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const yaml = require('js-yaml');
const { PassThrough } = require('node:stream');
const inquirer = require('inquirer');

const { chooseProvider } = require('../src/core/init-application');
const { evaluateDedicatedEligibility } = require('../src/core/hardware-probe');
const { t } = require('../src/core/i18n');
const {
  COMPUTER_WITH_CARD: GPU_8G, COMPUTER_WITHOUT_CARD: NO_CARD,
  createSandbox, cliEnv, runCliSync, createGradleProject, placeModelEdition, snapshotDirectory,
} = require('./harness');

const MAC = { ...NO_CARD, platform: 'darwin', arch: 'arm64', isAppleSilicon: true, hostRamGb: 24, dockerVmRamGb: 8, effectiveRamGb: 8 };
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const CONFIG_FILE = path.join('src', 'main', 'resources', 'config', 'application.yml');

const INSTALLED = { edition: 'a1a1a1a1a1a1', dir: 'models/contexa-l1/a1a1a1a1a1a1', rank: 32 };

async function answerProviderQuestion(hardware, keys, previous = null, model = INSTALLED) {
  const input = new PassThrough();
  const output = new PassThrough();
  let screen = '';
  output.on('data', chunk => { screen += chunk.toString('utf8'); });
  const original = inquirer.prompt;
  inquirer.prompt = inquirer.createPromptModule({ input, output });
  try {
    const pending = chooseProvider({}, previous, true, { hardware, eligibility: evaluateDedicatedEligibility(hardware), model });
    setTimeout(() => input.write(keys), 50);
    const provider = await pending;
    // inquirer wraps long lines at the output width, so the screen is compared with each line break folded into a space.
    return { provider, screen: screen.replace(ANSI, '').replace(/[ \t]*\n[ \t]*/g, ' ') };
  } finally {
    inquirer.prompt = original;
  }
}

test('without a graphics card only commercial models can be chosen, and the reason is shown for each model that runs here', async () => {
  const enter = await answerProviderQuestion(NO_CARD, '\n');
  assert.equal(enter.provider, 'openai', 'Enter takes the highlighted default');
  assert.ok(enter.screen.includes(`1) ${t('init.prompt.provider.openai')}`), enter.screen);
  assert.ok(enter.screen.includes(`2) ${t('init.prompt.provider.anthropic')}`), enter.screen);
  assert.doesNotMatch(enter.screen, /\d\) (Contexa|Ollama)/, 'models this computer cannot run are not numbered');
  assert.match(enter.screen, /Contexa Dedicated sLLM .* - requires NVIDIA GPU 8GB\+/);
  assert.match(enter.screen, /Contexa Hybrid .* - requires NVIDIA GPU 8GB\+/);
  assert.match(enter.screen, /Ollama - needs an NVIDIA graphics card .* on a processor one decision takes tens of seconds/);
  assert.match(enter.screen, /no graphics card for a model that decides \(no NVIDIA GPU\)\. Choose a commercial model, or run contexa init --llm-url/);

  assert.equal((await answerProviderQuestion(NO_CARD, '2\n')).provider, 'anthropic');
  assert.equal((await answerProviderQuestion(NO_CARD, '\n', 'dedicated')).provider, 'openai');
  const small = { ...GPU_8G, nvidiaGpuName: 'NVIDIA GeForce GTX 1650', nvidiaVramGb: 4 };
  assert.match((await answerProviderQuestion(small, '\n')).screen, /decides \(NVIDIA GeForce GTX 1650 4GB\)/);
});

test('a project that was set up with Ollama keeps it on a computer without a graphics card, and is told how slow it is', async () => {
  const enter = await answerProviderQuestion(NO_CARD, '\n', 'ollama');
  assert.equal(enter.provider, 'ollama', 'Enter changes nothing');
  assert.match(enter.screen, /1\) Ollama - as this project is set up now; without a graphics card one decision takes tens of seconds/);
  assert.equal((await answerProviderQuestion(NO_CARD, '2\n', 'ollama')).provider, 'openai');
});

test('a graphics card without room for the model server still runs a general model', async () => {
  const enter = await answerProviderQuestion({ ...GPU_8G, diskFreeGb: 20 }, '\n', 'dedicated');
  assert.equal(enter.provider, 'ollama');
  assert.ok(enter.screen.includes(`1) ${t('init.prompt.provider.ollama')}`), enter.screen);
  assert.doesNotMatch(enter.screen, /no graphics card/);
});

test('on a computer that meets the dedicated requirements, all five models are numbered and the dedicated one is the default', async () => {
  const enter = await answerProviderQuestion(GPU_8G, '\n');
  assert.equal(enter.provider, 'dedicated');
  assert.match(enter.screen, /1\) Contexa Dedicated sLLM/);
  assert.match(enter.screen, /2\) Contexa Hybrid/);
  assert.ok(enter.screen.includes(`5) ${t('init.prompt.provider.anthropic')}`), enter.screen);
  assert.equal((await answerProviderQuestion(GPU_8G, '\n', 'openai')).provider, 'openai', 'the previous choice stays the default');
});

test('a computer that can run the dedicated model but has none yet is offered it first, and told that choosing it installs it', async () => {
  const enter = await answerProviderQuestion(GPU_8G, '\n', null, null);
  assert.equal(enter.provider, 'dedicated');
  assert.match(enter.screen, /1\) Contexa Dedicated sLLM .* - choosing it downloads and installs it now/);
  assert.match(enter.screen, /2\) Contexa Hybrid .* - choosing it downloads and installs it now/);
  assert.equal((await answerProviderQuestion(GPU_8G, '3\n', null, null)).provider, 'ollama');
  assert.equal((await answerProviderQuestion(GPU_8G, '\n', 'ollama', null)).provider, 'ollama', 'a project keeps what it was set up with');
  assert.doesNotMatch((await answerProviderQuestion(GPU_8G, '\n')).screen, /choosing it downloads/, 'an installed model is not downloaded again');
});

test('a Mac runs the dedicated model from a file: without it choosing the model installs it, and a script is told the command', async t => {
  for (const model of [null, INSTALLED]) {
    const enter = await answerProviderQuestion(MAC, '\n', null, model);
    assert.equal(enter.provider, 'dedicated');
    assert.match(enter.screen, /1\) Contexa Dedicated sLLM .* - choosing it downloads and installs it now/);
  }
  const file = { ...INSTALLED, form: 'gguf', rank: null };
  const ready = await answerProviderQuestion(MAC, '\n', null, file);
  assert.equal(ready.provider, 'dedicated');
  assert.doesNotMatch(ready.screen, /choosing it downloads/);
  assert.match((await answerProviderQuestion(GPU_8G, '\n', null, file)).screen, /choosing it downloads/, 'a graphics card runs another form');
  assert.equal((await answerProviderQuestion(NO_CARD, '\n', null, file)).provider, 'openai', 'a processor runs none');
  const sandbox = await createSandbox('ctxa-mac-');
  t.after(() => fs.remove(sandbox.root));
  const project = await createGradleProject(sandbox.root, 'mac-app');
  const before = await snapshotDirectory(project);
  const refused = runCliSync(['init', '--yes', '--provider', 'dedicated', '--dir', project], {
    env: cliEnv(sandbox, { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(MAC) }),
  });
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.stderr, /DEDICATED_MODEL_NOT_INSTALLED/);
  assert.deepEqual(await snapshotDirectory(project), before);
});

test('init --yes takes the Contexa model where it is installed, and otherwise names the command that installs it', async t => {
  const sandbox = await createSandbox('ctxa-dedicated-default-');
  t.after(() => fs.remove(sandbox.root));
  const env = cliEnv(sandbox);
  const settings = async project => yaml.load(await fs.readFile(path.join(project, CONFIG_FILE), 'utf8'));

  const before = await createGradleProject(sandbox.root, 'before-app');
  const general = runCliSync(['init', '--yes', '--dir', before], { env });
  assert.equal(general.code, 0, general.output);
  assert.equal((await settings(before)).contexa.llm.selection.chat.priority, 'ollama');
  assert.match(general.stdout, /can run the model Contexa publishes.*contexa model install/);

  await placeModelEdition(sandbox);
  const after = await createGradleProject(sandbox.root, 'after-app');
  const dedicated = runCliSync(['init', '--yes', '--dir', after], { env });
  assert.equal(dedicated.code, 0, dedicated.output);
  assert.equal((await settings(after)).contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.doesNotMatch(dedicated.stdout, /contexa model install/);

  // A project keeps the model it was set up with, and an application that uses the OpenAI connection keeps that.
  assert.equal(runCliSync(['init', '--yes', '--dir', before], { env }).code, 0);
  assert.equal((await settings(before)).contexa.llm.selection.chat.priority, 'ollama');
  const own = await createGradleProject(sandbox.root, 'own-openai-app', { yml: 'spring:\n  ai:\n    openai:\n      api-key: own\n' });
  const kept = runCliSync(['init', '--yes', '--dir', own], { env });
  assert.equal(kept.code, 0, kept.output);
  assert.equal((await settings(own)).contexa.llm.selection.chat.priority, 'ollama');
});

test('a project set up with the dedicated model: init --yes again keeps it, and stops unchanged on a computer that no longer meets it', async t => {
  const sandbox = await createSandbox('ctxa-dedicated-again-');
  t.after(() => fs.remove(sandbox.root));
  const project = await createGradleProject(sandbox.root, 'dedicated-again-app');
  await placeModelEdition(sandbox);
  const env = hardware => cliEnv(sandbox, { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(hardware) });

  const first = runCliSync(['init', '--yes', '--provider', 'dedicated', '--dir', project], { env: env(GPU_8G) });
  assert.equal(first.code, 0, first.output);
  const firstConfig = yaml.load(await fs.readFile(path.join(project, CONFIG_FILE), 'utf8'));
  assert.equal(firstConfig.contexa.llm.embedding.ollama.model, 'bge-m3');

  const again = runCliSync(['init', '--yes', '--dir', project], { env: env(GPU_8G) });
  assert.equal(again.code, 0, again.output);
  assert.doesNotMatch(again.output, /TypeError|Cannot read properties of null/);
  const config = yaml.load(await fs.readFile(path.join(project, CONFIG_FILE), 'utf8'));
  assert.equal(config.contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.deepEqual(config.spring.ai.openai, firstConfig.spring.ai.openai,
    'the connection Contexa wrote itself does not count as the application\'s own');
  assert.equal(config.contexa.llm.embedding.ollama.model, 'bge-m3',
    'the database keeps the embedding model it was filled with');

  const before = await snapshotDirectory(project);
  const weaker = runCliSync(['init', '--yes', '--dir', project], { env: env(NO_CARD) });
  assert.notEqual(weaker.code, 0, weaker.output);
  assert.match(weaker.output, /DEDICATED_HARDWARE_INELIGIBLE/);
  assert.match(weaker.output, /--provider openai or --provider anthropic, or connect a remote server with --llm-url/);
  assert.deepEqual(await snapshotDirectory(project), before, 'no file changed when the computer no longer meets the requirements');
});
