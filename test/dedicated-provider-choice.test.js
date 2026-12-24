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
  createSandbox, cliEnv, runCliSync, createGradleProject, placeModelEdition, snapshotDirectory,
} = require('./harness');

const GPU_8G = {
  platform: 'win32', arch: 'x64', isAppleSilicon: false,
  hostRamGb: 64, dockerVmRamGb: 32, effectiveRamGb: 32, diskFreeGb: 100,
  nvidiaGpu: true, nvidiaGpuName: 'NVIDIA GeForce RTX 4060', nvidiaVramGb: 8,
  dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
};
const LOW_SPEC = {
  platform: 'win32', arch: 'x64', isAppleSilicon: false,
  hostRamGb: 8, dockerVmRamGb: 4, effectiveRamGb: 4, diskFreeGb: 50,
  nvidiaGpu: false, nvidiaGpuName: null, nvidiaVramGb: 0,
  dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: false,
};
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
    const pending = chooseProvider({}, previous, true, { eligibility: evaluateDedicatedEligibility(hardware), model });
    setTimeout(() => input.write(keys), 50);
    const provider = await pending;
    // inquirer wraps long lines at the output width, so the screen is compared with each line break folded into a space.
    return { provider, screen: screen.replace(ANSI, '').replace(/[ \t]*\n[ \t]*/g, ' ') };
  } finally {
    inquirer.prompt = original;
  }
}

test('on a computer below the dedicated requirements, the numbers on the screen are the ones chosen and the reason is shown', async () => {
  const ollama = t('init.prompt.provider.ollama');
  const anthropic = t('init.prompt.provider.anthropic');

  const enter = await answerProviderQuestion(LOW_SPEC, '\n');
  assert.equal(enter.provider, 'ollama', 'Enter takes the highlighted default');
  assert.ok(enter.screen.includes(`1) ${ollama}`), enter.screen);
  assert.ok(enter.screen.includes(`3) ${anthropic}`), enter.screen);
  assert.doesNotMatch(enter.screen, /\d\) Contexa (Dedicated|Hybrid)/, 'models this computer cannot run are not numbered');
  assert.match(enter.screen, /Contexa Dedicated sLLM .* - requires NVIDIA GPU 8GB\+/);
  assert.match(enter.screen, /Contexa Hybrid .* - requires NVIDIA GPU 8GB\+/);

  assert.equal((await answerProviderQuestion(LOW_SPEC, '3\n')).provider, 'anthropic');
  assert.equal((await answerProviderQuestion(LOW_SPEC, '1\n')).provider, 'ollama');
  assert.equal((await answerProviderQuestion(LOW_SPEC, '\n', 'dedicated')).provider, 'ollama',
    'a previous dedicated choice the computer no longer meets falls back to the Ollama default');
});

test('on a computer that meets the dedicated requirements, all five models are numbered and the dedicated one is the default', async () => {
  const enter = await answerProviderQuestion(GPU_8G, '\n');
  assert.equal(enter.provider, 'dedicated');
  assert.match(enter.screen, /1\) Contexa Dedicated sLLM/);
  assert.match(enter.screen, /2\) Contexa Hybrid/);
  assert.ok(enter.screen.includes(`5) ${t('init.prompt.provider.anthropic')}`), enter.screen);
  assert.equal((await answerProviderQuestion(GPU_8G, '\n', 'openai')).provider, 'openai', 'the previous choice stays the default');
});

test('a computer that could run the dedicated model but has none installed is shown the command that installs it', async () => {
  const enter = await answerProviderQuestion(GPU_8G, '\n', null, null);
  assert.equal(enter.provider, 'ollama');
  assert.doesNotMatch(enter.screen, /\d\) Contexa (Dedicated|Hybrid)/);
  assert.match(enter.screen, /Contexa Dedicated sLLM .* - not installed yet: contexa model install/);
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
  const weaker = runCliSync(['init', '--yes', '--dir', project], { env: env(LOW_SPEC) });
  assert.notEqual(weaker.code, 0, weaker.output);
  assert.match(weaker.output, /DEDICATED_HARDWARE_INELIGIBLE/);
  assert.match(weaker.output, /--provider ollama\/openai\/anthropic, or connect a remote server with --llm-url/);
  assert.deepEqual(await snapshotDirectory(project), before, 'no file changed when the computer no longer meets the requirements');
});
