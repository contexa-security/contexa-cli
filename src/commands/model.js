'use strict';

// `contexa model`: the Contexa model on this computer.
//
//   install   put an edition in place and set everything up with it. The rest (the model server, the database, the
//             embedding model, the build file and the settings of the project) is what `contexa init` does, through init.
//             With --offline everything comes from a bundle, with --edition enterprise it is the edition given on request.
//   verify    are the files the installed ones, does the server run them, does the project use that server, does each model answer
//   status    which edition, which server, which Zero Trust mode; changes nothing
//   rollback  put the previous edition back in use
//   bundle    write everything install downloads into a folder, for a computer without the internet
//   publish   put an edition into a Hugging Face repository of the user

const chalk = require('chalk');
const { Option } = require('commander');
const fs = require('fs-extra');
const http = require('http');
const inquirer = require('inquirer');
const ora = require('ora');
const path = require('path');
const releaseManifest = require('../../release-manifest.json');
const { getLocale, setCommand, t } = require('../core/i18n');
const { detectSpringProject } = require('../core/detector');
const { catalog, evaluateDedicatedEligibility, modelServerGaps, probeHardware } = require('../core/hardware-probe');
const huggingFace = require('../core/hugging-face');
const { executeInit, localProblemError } = require('../core/init-application');
const { AGENTS_SUFFIX, DEDICATED_MODEL } = require('../core/injector/config');
const { INSTALL_MODES, loadManifest } = require('../core/manifest');
const local = require('../core/local-infra');
const { bundleSource, checkBundle, createBundle, openBundle } = require('../core/model-bundle');
const { modelToInstall, olderThan } = require('../core/model-install');
const store = require('../core/model-store');
const { configValue, modelSettingProblems, projectSettings } = require('../core/project-settings');
const { findInstallRoot, print } = require('./doctor');

// What the engine waits for one call to a model.
const ANSWER_TIMEOUT_MS = 60000;

function step(text) {
  return ora({ text, discardStdin: false }).start();
}

// Work that shows on one line what it is doing, and ends with a line that says how it went; why it failed is the error's text.
async function shown(key, work, doneText) {
  const spinner = step(t(key));
  try {
    const result = await work(spinner);
    spinner.succeed(doneText(result));
    return result;
  } finally {
    spinner.stop();
  }
}

const inGb = bytes => (bytes / 1024 ** 3).toFixed(1);

// An edition as a person knows it: its name when Contexa released it, and what tells it apart from every other.
function nameOf(edition) {
  const known = store.releasedAs(edition);
  return known ? `${t(`models.edition.${known.edition}`)} ${known.version} (${edition.slice(0, 12)})` : t('models.edition.other', edition);
}

// Whether it is one of those that are given on request.
function isOnRequest(edition) {
  const known = store.releasedAs(edition);
  return Boolean(known) && known.edition !== 'community';
}

const reasonOf = taken => taken[getLocale()] || taken.en;

// An edition Contexa took back is not put in use, whether it comes from the internet, from a bundle or is the one before.
function refuseWithdrawn(edition) {
  const taken = store.withdrawn(edition);
  if (taken) throw store.modelError('MODEL_WITHDRAWN', 'models.error.withdrawn', nameOf(edition), reasonOf(taken));
}

// The Java libraries contexa adds to a project's build; none of them is in a bundle.
const { starter, dependencyVersions } = releaseManifest;
const JAVA_LIBRARIES = [
  `${starter.groupId}:${starter.artifactId}:${starter.version}`, `org.springframework.ai:spring-ai-bom:${dependencyVersions.springAiBom}`,
].join(', ');

// --- install ----------------------------------------------------------------------------------

function computerNotReady(gaps) {
  const list = gaps.map(gap => `\n    - ${t(gap.key, ...(gap.args || []))}`).join('');
  const error = store.modelError('MODEL_COMPUTER_NOT_READY', 'models.error.computer', list);
  error.hintKey = gaps.some(gap => gap.key === 'models.need.gpu') ? 'models.hint.noCard' : 'models.hint.again';
  return error;
}

// What the project was set up with stays: a commercial model for the second look, and a database of the customer's own.
async function keptChoices(dir) {
  const installRoot = await findInstallRoot(dir);
  const manifest = installRoot ? await loadManifest(installRoot, INSTALL_MODES.NORMAL).catch(() => null) : null;
  const metadata = (manifest && manifest.metadata) || {};
  const kept = { provider: metadata.provider === 'hybrid' ? 'hybrid' : 'dedicated' };
  if (metadata.database && metadata.database.external) {
    const { settingsFile, hostFiles } = await projectSettings(await detectSpringProject(dir, { probeDocker: false }));
    kept.dbUrl = metadata.database.url;
    kept.dbUsername = configValue(settingsFile, hostFiles, 'contexa.datasource.username');
  }
  return kept;
}

// Whether Ollama is to run the model from a file: on a Mac, when there is a file for it. A computer with an NVIDIA card is told what
// keeps the card from being used, and one with neither is not set up to decide on its processor.
async function ollamaFile(opts, release, hardware, tierSpec) {
  const given = Boolean(opts.adapter) && await store.folderForm(opts.adapter) === store.GGUF;
  const card = hardware.nvidiaGpu && hardware.nvidiaVramGb >= catalog.requirements.minGpu8gVramGb;
  if (given && card) throw store.modelError('MODEL_FILE_FOR_ANOTHER_COMPUTER', 'models.error.fileForMac');
  if (card || !tierSpec || tierSpec.engine !== 'ollama' || opts.offline) return false;
  return given || (!opts.adapter && Object.keys(release.gguf || {}).length > 0);
}

async function runInstall(opts, published = catalog.adapter.release) {
  const onRequest = opts.edition && opts.edition !== 'community' ? opts.edition : null;
  setCommand(onRequest ? `contexa model install --edition ${onRequest}` : 'contexa model install');
  const release = onRequest ? catalog.adapter.onRequest[onRequest] : published;
  const dir = path.resolve(opts.dir || process.cwd());
  const server = (await local.loadState()).vllm || null;
  const hardware = probeHardware({ targetDir: dir });
  // The server and its base model are here already: no room for them is needed again.
  if (server) hardware.diskFreeGb = null;
  const { tierSpec } = evaluateDedicatedEligibility(hardware);
  const file = await ollamaFile(opts, release, hardware, tierSpec);
  const gaps = file ? [] : modelServerGaps(hardware);
  if (gaps.length) throw computerNotReady(gaps);
  const bundle = opts.offline ? await openBundle(opts.offline, tierSpec) : null;
  // init makes a sample application in an empty folder; a model is installed for an application that is there. A build file
  // that cannot be read is reported by init.
  const found = await detectSpringProject(dir, { probeDocker: false }).catch(() => null);
  if (found && !found.isSpring && found.ambiguousModules.length === 0) {
    throw store.modelError('MODEL_PROJECT_REQUIRED', 'models.error.projectRequired', dir);
  }
  if (bundle) {
    console.log(`\n  ${t('models.bundle.opened', bundle.dir, bundle.sha256)}\n`);
    await shown('models.step.bundleCheck', spinner => checkBundle(bundle, spinner), () => t('models.step.bundleChecked'));
  }
  const source = bundle ? await bundleSource(bundle)
    : opts.adapter ? await store.folderSource(opts.adapter)
      : onRequest ? store.requestedSource(onRequest, tierSpec.form) : store.releaseSource(release, tierSpec.form);
  if (!source) throw store.modelError('MODEL_NOT_PUBLISHED', 'models.error.notPublished');
  refuseWithdrawn(source.edition);
  if (source.minimumContexa && olderThan(starter.version, source.minimumContexa)) {
    throw store.modelError('MODEL_NEEDS_NEWER_CONTEXA', 'models.error.needsContexa', source.minimumContexa, starter.version);
  }

  if (isOnRequest(source.edition)) console.log(`\n  ${t('models.request.terms', nameOf(source.edition), store.pageOf(source.origin))}`);
  const model = await modelToInstall(source, bundle);
  let done;
  try {
    done = await executeInit({ dir, yes: opts.yes, ...await keptChoices(dir), model });
  } catch (error) {
    await model.undo();
    if (bundle && ['STARTER_UNAVAILABLE', 'DEPENDENCY_RESOLUTION_FAILED'].includes(error.code)) {
      error.messageKey = 'models.error.companyRepository';
      error.messageArgs = [error.messageArgs[0], JAVA_LIBRARIES];
    }
    throw error;
  }
  if (!done) return;
  console.log(chalk.green(`  ${t('models.install.done', nameOf(source.edition))}`));
  // A settings file the user edited is kept by init, with the lines to change listed; the project does not use the model yet.
  const problem = await projectProblem(done.project.projectDir, await local.loadState(), model);
  if (problem) {
    console.log(chalk.yellow(`  ! ${t('models.install.projectOpen', problem)}`));
    process.exitCode = 1;
  }
  console.log(chalk.white(`  ${t('models.install.next')}\n`));
}

// --- the server and the project ---------------------------------------------------------------

const serverUrl = server => `http://127.0.0.1:${server.port}`;

// Where the edition in use is asked: Ollama for a GGUF file, the model server for the other forms; null when there is no server.
function addressOf(state, record) {
  if (record && record.form === store.GGUF) return local.ollamaUrlOf(state);
  return state.vllm ? serverUrl(state.vllm) : null;
}

// What serves the edition in use on this computer: { ok, text }, with the text for the screen.
async function serverCheck(state, edition, record) {
  if (record && record.form === store.GGUF) {
    const url = addressOf(state, record);
    const { reached, runs } = await local.runsModelFile(url, DEDICATED_MODEL, record);
    if (runs) return { ok: true, text: t('models.server.ok', url, DEDICATED_MODEL) };
    return { ok: false, text: t(reached ? 'models.server.otherFile' : 'models.server.silent', url, DEDICATED_MODEL) };
  }
  const server = state.vllm;
  if (!server) return { ok: false, text: t('models.server.none') };
  const url = serverUrl(server);
  const cards = await local.vllmModelCards(url);
  if (!cards) return { ok: false, text: t('models.server.silent', url) };
  const card = cards.find(item => item.id === DEDICATED_MODEL);
  if (!card) return { ok: false, text: t('models.server.without', url, DEDICATED_MODEL) };
  const root = String(card.root || '');
  const running = root.startsWith(`${local.MODEL_MOUNT}/`) ? path.posix.basename(root) : edition;
  if (running !== edition) return { ok: false, text: t('models.server.other', url, running, edition || '-') };
  const agents = `${DEDICATED_MODEL}${AGENTS_SUFFIX}`;
  if (record && record.agents && !cards.some(item => item.id === agents)) return { ok: false, text: t('models.server.without', url, agents) };
  return { ok: true, text: t('models.server.ok', url, DEDICATED_MODEL) };
}

// Why a project's requests do not go to the model of this computer, or null when they do.
async function projectProblem(dir, state, edition) {
  const form = edition && edition.form;
  const project = await detectSpringProject(dir, { probeDocker: false }).catch(() => null);
  if (!project || !project.isSpring) return t('doctor.project.none');
  const settings = await projectSettings(project);
  // An application may set everything itself; then there is no file of contexa and its own files are read.
  if (!settings.settingsFile && !configValue(null, settings.hostFiles, 'contexa.llm.selection.chat.priority')) {
    return t('doctor.settings.none');
  }
  const problems = await modelSettingProblems(settings, {
    inOllama: form === store.GGUF, serverUrl: addressOf(state, { form }), forAgents: Boolean(edition && edition.agents),
  });
  return problems.join('; ') || null;
}

// --- verify -----------------------------------------------------------------------------------

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const request = http.request(url, {
      method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => { clearTimeout(timer); resolve({ status: response.statusCode, text }); });
      response.on('error', reject);
    });
    const timer = setTimeout(() => request.destroy(Object.assign(new Error('timeout'), { code: 'ANSWER_TIMEOUT' })), ANSWER_TIMEOUT_MS);
    request.on('error', error => { clearTimeout(timer); reject(error); });
    request.end(data);
  });
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// One small fixed request with an answer format, as the engine sends its own: does a JSON answer come back, and how fast.
async function askOnce(url, model) {
  const started = Date.now();
  try {
    const response = await postJson(`${url}/v1/chat/completions`, {
      model,
      temperature: 0,
      seed: 1,
      max_tokens: 64,
      messages: [
        { role: 'system', content: 'Answer with one JSON object and nothing else.' },
        { role: 'user', content: 'Return {"status":"ready"}.' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'readiness',
          schema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'], additionalProperties: false },
        },
      },
    });
    if (response.status !== 200) return { problem: t('models.request.refused', response.status) };
    const reply = parseJson(response.text);
    const content = reply && Array.isArray(reply.choices) && reply.choices[0] && reply.choices[0].message
      ? parseJson(reply.choices[0].message.content) : null;
    if (!content || typeof content !== 'object') return { problem: t('models.request.notJson') };
    return { seconds: ((Date.now() - started) / 1000).toFixed(2) };
  } catch (error) {
    return { problem: error.code === 'ANSWER_TIMEOUT' ? t('models.request.timeout', ANSWER_TIMEOUT_MS / 1000) : error.message };
  }
}

async function runVerify(opts) {
  const results = [];
  const add = (status, key, detail, fix) => results.push({ status, label: t(key), detail, fix });
  console.log(chalk.cyan(`\n  ${t('models.verify.title')}\n`));
  const dir = path.resolve(opts.dir || process.cwd());
  const { current, previous } = await store.modelState();
  const state = await local.loadState();

  const record = await store.readEdition(current);
  if (!record) {
    add('fail', 'models.label.files', t('models.files.none'), t('models.fix.install'));
  } else {
    const changed = await store.changedFiles(record);
    if (changed.length) {
      add('fail', 'models.label.files', t('models.files.changed', changed.join(', ')),
        t(previous ? 'models.fix.filesOrRollback' : 'models.fix.files'));
    } else {
      add('ok', 'models.label.files', t('models.files.ok', Object.keys(record.files).length, nameOf(current)));
    }
    const taken = store.withdrawn(current);
    if (taken) add('fail', 'models.label.release', t('models.release.withdrawn', reasonOf(taken)), t('models.fix.withdrawn'));
  }

  const serving = await serverCheck(state, current, record);
  add(serving.ok ? 'ok' : 'fail', 'models.label.server', serving.text,
    serving.ok ? null : t(record ? 'models.fix.server' : 'models.fix.install'));

  const problem = await projectProblem(dir, state, record);
  if (problem) add('fail', 'models.label.project', problem, t(record ? 'models.fix.project' : 'models.fix.install'));
  else add('ok', 'models.label.project', t('models.project.ok', DEDICATED_MODEL));

  if (!serving.ok) {
    add('warn', 'models.label.request', t('models.request.notSent'));
  } else {
    // Each of the two adapters can be the one that does not answer.
    const asked = record && record.agents
      ? [['models.label.requestPeople', DEDICATED_MODEL], ['models.label.requestAgents', `${DEDICATED_MODEL}${AGENTS_SUFFIX}`]]
      : [['models.label.request', DEDICATED_MODEL]];
    for (const [label, model] of asked) {
      const answer = await askOnce(addressOf(state, record), model);
      if (answer.problem) add('fail', label, answer.problem, t('models.fix.server'));
      else add('ok', label, t('models.request.ok', answer.seconds));
    }
  }
  print(results);
  console.log(chalk.gray(`\n  ${t('models.verify.note')}\n`));
}

// --- status -----------------------------------------------------------------------------------

const MODE_TEXTS = { SHADOW: 'models.mode.shadow', ENFORCE: 'models.mode.enforce' };

async function zeroTrustMode(dir) {
  const project = await detectSpringProject(dir, { probeDocker: false }).catch(() => null);
  if (!project || !project.isSpring) return t('doctor.project.none');
  const { settingsFile, hostFiles } = await projectSettings(project);
  const mode = configValue(settingsFile, hostFiles, 'contexa.security.zerotrust.mode');
  if (!mode) return t(settingsFile ? 'models.mode.unset' : 'doctor.notSetUp');
  const key = MODE_TEXTS[mode.toUpperCase()];
  return key ? t(key) : mode;
}

async function describeEdition(edition) {
  if (!edition) return t('models.status.none');
  const record = await store.readEdition(edition);
  // The label before it says already that it is an edition.
  const name = store.releasedAs(edition) ? nameOf(edition) : edition;
  if (!record) return `${name}: ${t('models.status.gone')}`;
  return `${name}: ${t('models.status.edition', record.origin.path || record.origin.repository, record.installedAt.slice(0, 10))}`;
}

async function runStatus(opts) {
  const { current, previous } = await store.modelState();
  const rows = [
    ['models.status.current', await describeEdition(current)],
    ['models.status.previous', await describeEdition(previous)],
    ['models.label.server', (await serverCheck(await local.loadState(), current, await store.readEdition(current))).text],
    ['models.status.mode', await zeroTrustMode(path.resolve(opts.dir || process.cwd()))],
  ].map(([key, text]) => [t(key), text]);
  console.log(chalk.cyan(`\n  ${t('models.status.title')}\n`));
  for (const [label, text] of rows) console.log(`  ${chalk.white(`${label}:`)} ${text}`);
  for (const edition of [current, previous].filter(store.withdrawn)) {
    console.log(chalk.yellow(`  ! ${nameOf(edition)}: ${t('models.release.withdrawn', reasonOf(store.withdrawn(edition)))}`));
  }
  console.log(chalk.gray(`\n  ${t('models.status.note')}\n`));
}

// --- rollback ---------------------------------------------------------------------------------

async function runRollback() {
  setCommand('contexa model rollback');
  const state = await store.modelState();
  const record = await store.readEdition(state.previous);
  if (!record) throw store.modelError('MODEL_NO_PREVIOUS', 'models.error.noPrevious');
  refuseWithdrawn(state.previous);
  const changed = await store.changedFiles(record);
  if (changed.length) throw store.modelError('MODEL_FILES_CHANGED', 'models.error.previousChanged', state.previous, changed.join(', '));
  if (record.form === store.GGUF) return switchFile(state, record);
  const server = (await local.loadState()).vllm;
  if (!server) throw store.modelError('MODEL_SERVER_MISSING', 'models.error.serverMissing');
  const plan = await local.planLocalServices({
    needOllama: false, needPostgres: false, needVllm: true, vllmTierSpec: catalog.tiers[server.tier], vllmAdapter: record,
  });
  if (plan.problems.length) throw localProblemError(plan.problems[0]);

  const spinner = step(t('models.step.switching', state.previous));
  try {
    await local.startLocalServices(plan);
    await store.setModelState({ current: state.previous, previous: state.current });
  } catch (error) {
    spinner.fail(t('models.step.switchFailed', state.previous));
    await undoInstall({ before: state, server, edition: null });
    throw error;
  }
  spinner.stop();
  rolledBack(state);
}

function rolledBack(state) {
  console.log(chalk.green(`\n  ${t('models.rollback.done', nameOf(state.previous), nameOf(state.current))}`));
  console.log(chalk.white(`  ${t('models.install.next')}\n`));
}

// The same where Ollama runs the model: it is given the previous edition's file.
async function switchFile(state, record) {
  const spinner = step(t('models.step.switching', state.previous));
  try {
    await local.runModelFile(local.ollamaUrlOf(await local.loadState()), DEDICATED_MODEL, record);
    await store.setModelState({ current: state.previous, previous: state.current });
  } catch (error) {
    spinner.fail(t('models.step.switchFailed', state.previous));
    await undoInstall({ before: state, server: undefined, edition: null });
    throw store.modelError('MODEL_NOT_TAKEN', 'models.error.fileNotTaken', error.message);
  }
  spinner.stop();
  rolledBack(state);
}

// --- bundle -----------------------------------------------------------------------------------

// The edition in use with its files as they were installed, for a command that passes them on.
async function intactEdition(missingKey) {
  const record = await store.activeModel();
  if (!record) throw store.modelError('MODEL_NOT_INSTALLED', missingKey);
  const changed = await store.changedFiles(record);
  if (changed.length) {
    throw store.modelError('MODEL_FILES_CHANGED', 'models.error.filesChanged', record.edition, changed.join(', '));
  }
  return record;
}

async function runBundle(opts) {
  setCommand('contexa model bundle');
  const out = path.resolve(opts.out);
  const record = await intactEdition('models.error.notInstalled');
  if (record.form === store.GGUF) throw store.modelError('MODEL_BUNDLE_NEEDS_CARD', 'models.error.bundleNeedsCard');
  const state = await local.loadState();
  if (!state.vllm) throw store.modelError('MODEL_SERVER_MISSING', 'models.error.serverMissing');
  const docker = local.dockerStatus();
  if (!docker.daemon) throw localProblemError({ code: docker.cli ? 'DOCKER_STOPPED' : 'DOCKER_MISSING' });
  console.log('');
  const made = await shown('models.step.bundleMaking', spinner => createBundle({ out, record, state, spinner }),
    result => t('models.step.bundleMade', result.files, inGb(result.bytes)));
  const line = text => console.log(`  ${text}`);
  console.log(chalk.green(`\n  ${t('models.bundle.done', nameOf(record.edition), out)}`));
  if (isOnRequest(record.edition)) line(chalk.yellow(t('models.bundle.onRequest')));
  line(t('models.bundle.checksum', made.sha256));
  console.log(chalk.white(`\n  ${t('models.bundle.next')}`));
  line(`  1. ${t('models.bundle.next.copy')}`);
  line(`  2. ${t('models.bundle.next.install')}`);
  console.log(chalk.cyan('       contexa model install --offline <folder>'));
  console.log(chalk.gray(`\n  ${t('models.bundle.java', JAVA_LIBRARIES)}\n`));
}

// A model that is given on request is for the organization that asked for it. It is known by its weights, so neither a copied folder nor
// another name hides it, and it is refused for a private repository as well: who reads that one is not known here.
function refuseOnRequest(upload, edition) {
  const weights = store.weightsOnRequest();
  const known = upload.filter(file => weights.has(file.sha256)).map(file => file.path);
  if (known.length || isOnRequest(edition)) {
    throw store.modelError('MODEL_PUBLISH_ON_REQUEST', 'models.error.publishOnRequest', known.join(', ') || nameOf(edition));
  }
}

// Python's own formats run code when they are read, so nothing of them is put before others.
const RUNS_CODE = /\.(?:bin|pt|pth|ckpt|pkl|pickle|joblib|npy|npz|py)$/i;

// --- publish ----------------------------------------------------------------------------------

// The files of a folder (or one file) under the name they get in the repository. What starts with a dot is left out: it belongs
// to a tool, not to the model.
async function filesUnder(given, prefix) {
  const root = path.resolve(given);
  const stat = await fs.stat(root).catch(() => null);
  const files = [];
  async function visit(dir, below) {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((left, right) => (left.name < right.name ? -1 : 1))) {
      if (entry.name.startsWith('.')) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(file, `${below}/${entry.name}`);
      else files.push({ path: `${below}/${entry.name}`, file });
    }
  }
  if (stat && stat.isFile()) files.push({ path: `${prefix}/${path.basename(root)}`, file: root });
  else if (stat) await visit(root, prefix);
  if (files.length === 0) throw store.modelError('MODEL_FILES_MISSING', 'models.error.filesMissing', root);
  return files;
}

async function publication(opts) {
  const card = opts.card && path.resolve(opts.card);
  if (!card || !(await fs.readFile(card, 'utf8').catch(() => '')).trim()) {
    throw store.modelError('MODEL_CARD_REQUIRED', 'models.error.cardRequired');
  }
  const extras = [];
  const merged = opts.merged4bit ? await store.folderSource(opts.merged4bit) : null;
  if (merged && merged.form !== store.MERGED_4BIT) throw store.modelError('MODEL_ADAPTER_UNFIT', 'models.error.mergedNot4Bit', merged.folder);
  for (const name of Object.keys(merged ? merged.files : {})) {
    extras.push({ path: `${store.MERGED_4BIT}/${name}`, file: path.join(merged.folder, name) });
  }
  for (const name of ['merged', 'gguf', 'report']) if (opts[name]) extras.push(...await filesUnder(opts[name], name));
  const token = huggingFace.readToken();
  if (!token) throw store.modelError('MODEL_TOKEN_MISSING', 'models.error.tokenMissing');
  const adapter = opts.adapter ? await store.folderSource(opts.adapter) : null;
  const installed = adapter ? null : await intactEdition('models.error.nothingToPublish');
  const { edition, form, files, dir } = adapter ? { ...adapter, dir: adapter.folder } : installed;
  // The repository has the adapter at its top; the merged model alone is not a release.
  if (![store.ADAPTER, store.ADAPTERS_4BIT].includes(form)) throw store.modelError('MODEL_ADAPTER_REQUIRED', 'models.error.publishAdapter');
  const names = Object.keys(files);
  const upload = [
    { path: 'README.md', file: card },
    ...names.map(name => ({ path: name, file: path.join(dir, name) })),
    ...extras,
  ];
  const refused = upload.filter(file => RUNS_CODE.test(file.path)).map(file => file.path);
  if (refused.length) throw store.modelError('MODEL_PUBLISH_RUNS_CODE', 'models.error.runsCode', refused.join(', '));
  for (const file of upload) {
    if (file.path.endsWith('.safetensors')) await store.checkTensors(file.file);
    file.bytes = (await fs.stat(file.file)).size;
    file.sha256 = await store.sha256File(file.file);
  }
  refuseOnRequest(upload, edition);
  return { edition, token, upload, names, merged4bit: merged ? merged.files : null };
}

// Of the GGUF files the one a computer without a graphics card installs: the only one, or the one in 4 bits.
function ggufOf(upload) {
  const files = upload.filter(file => file.path.startsWith(`${store.GGUF}/`) && file.path.endsWith('.gguf'));
  const file = files.length === 1 ? files[0] : files.find(({ path: name }) => /q4_k_m/i.test(name));
  return file ? { gguf: { [path.posix.basename(file.path)]: file.sha256 } } : {};
}

async function agreed(opts) {
  if (opts.yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw store.modelError('MODEL_PUBLISH_NOT_CONFIRMED', 'models.error.publishNotConfirmed');
  }
  const { proceed } = await inquirer.prompt([{
    type: 'confirm', name: 'proceed', message: t('models.publish.confirm'), default: false,
  }]);
  return proceed;
}

async function runPublish(opts) {
  setCommand('contexa model publish');
  const repository = opts.repo;
  if (!huggingFace.REPOSITORY.test(repository)) throw store.modelError('MODEL_REPOSITORY_INVALID', 'models.error.repositoryName', repository);
  console.log('');
  const { edition, token, upload, names, merged4bit } = await shown('models.step.publishReading', () => publication(opts),
    result => t('models.step.publishRead', result.upload.length));

  const hub = huggingFace.publisher(token);
  const existing = await hub.repository(repository);
  if (existing && !existing.private && opts.private) {
    throw store.modelError('MODEL_REPOSITORY_PUBLIC', 'models.error.repositoryPublic', repository);
  }
  const isPrivate = existing ? Boolean(existing.private) : Boolean(opts.private);
  console.log(chalk.cyan(`\n  ${t('models.publish.title', edition)}`));
  console.log(`  ${huggingFace.hubUrl()}/${repository}`);
  console.log(`  ${t(existing ? 'models.publish.existing' : 'models.publish.new')} - ${t(isPrivate ? 'models.publish.private' : 'models.publish.public')}\n`);
  for (const file of upload) console.log(`    ${file.path}  ${t('models.publish.bytes', file.bytes)}\n      sha256 ${file.sha256}`);
  console.log('');
  if (!await agreed(opts)) {
    console.log(chalk.yellow(`  ${t('models.publish.cancelled')}\n`));
    return;
  }

  const done = await shown('models.step.publishing', async spinner => {
    if (!existing) await hub.createRepository(repository, isPrivate);
    return hub.publish(repository, upload, `Contexa model, edition ${edition}`, (file, part, parts) => {
      spinner.text = t('models.step.publishFile', file.path, part, parts);
    });
  }, () => t('models.step.published'));
  console.log(chalk.green(`\n  ${t('models.publish.done', done.url || repository)}`));
  console.log(`  ${t('models.publish.release')}\n`);
  // The adapter's files, and those of the merged model for a card of 8 GB, are what install downloads, so they are what the
  // catalog names.
  const ofEdition = upload.filter(file => names.includes(file.path));
  const listed = folder => Object.fromEntries(ofEdition.filter(file => path.posix.dirname(file.path) === folder)
    .map(file => [path.posix.basename(file.path), file.sha256]));
  const [agents, base4bit] = [listed('agents'), listed('base')];
  const release = {
    repository, commit: done.commit, files: listed('.'),
    ...(Object.keys(agents).length ? { agents } : {}),
    ...(Object.keys(base4bit).length ? { base4bit } : {}),
    ...(merged4bit ? { merged4bit } : {}),
    ...ggufOf(upload),
  };
  console.log(`${JSON.stringify({ release }, null, 2)}\n`);
}

module.exports = function registerModelCommand(program) {
  const model = program.command('model').description(t('models.description'));
  model
    .command('install')
    .description(t('models.install.description'))
    .option('--dir <path>', t('init.option.dir'))
    .option('--adapter <folder>', t('models.option.adapter'))
    .addOption(new Option('--offline <folder>', t('models.option.offline')).conflicts('adapter'))
    .addOption(new Option('--edition <name>', t('models.option.edition')).choices(['community', ...Object.keys(catalog.adapter.onRequest)]).conflicts(['adapter', 'offline']))
    .option('--yes', t('init.option.yes'))
    .action(opts => runInstall(opts));
  model
    .command('verify')
    .description(t('models.verify.description'))
    .option('--dir <path>', t('init.option.dir'))
    .action(opts => runVerify(opts));
  model
    .command('status')
    .description(t('models.status.description'))
    .option('--dir <path>', t('init.option.dir'))
    .action(opts => runStatus(opts));
  model
    .command('rollback')
    .description(t('models.rollback.description'))
    .action(() => runRollback());
  model
    .command('bundle')
    .description(t('models.bundle.description'))
    .requiredOption('--out <folder>', t('models.option.out'))
    .action(opts => runBundle(opts));
  model
    .command('publish')
    .description(t('models.publish.description'))
    .requiredOption('--repo <owner/name>', t('models.option.repo'))
    .option('--card <file>', t('models.option.card'))
    .option('--adapter <folder>', t('models.option.publishAdapter'))
    .option('--merged-4bit <folder>', t('models.option.merged4bit'))
    .option('--merged <folder>', t('models.option.merged'))
    .option('--gguf <file>', t('models.option.gguf'))
    .option('--report <folder>', t('models.option.report'))
    .option('--private', t('models.option.private'))
    .option('--yes', t('models.option.publishYes'))
    .action(opts => runPublish(opts));
};
Object.assign(module.exports, { addressOf, runInstall });
