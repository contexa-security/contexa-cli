'use strict';

// What contexa init says after it set Contexa up: what changed, and the way to the first decision - open the application,
// sign in, ask for something, see the decision in the console.

const chalk = require('chalk');
const fs = require('fs');
const path = require('path');
const { t } = require('./i18n');
const { runApplication } = require('./app-runner');
const { ask, columns } = require('./ask');
const { runCommandText } = require('./build-tool');
const { credentialsPath } = require('./credentials');
const { usesProtectable } = require('./detector');
const { modelServerSpec } = require('./local-infra');
const { DEDICATED_MODEL, OPENAI_EMBEDDING_MODEL } = require('./injector/config');
const { configValue } = require('./project-settings');
const { warningArgs } = require('./ownership');
const { APPROXIMATE_MODEL_SIZE_GB, isDedicatedProvider } = require('./provider');

const DECISIONS = '/contexa/admin/zero-trust/decisions';

const pad = (text, width) => text + ' '.repeat(Math.max(1, width - columns(text)));
const relative = (baseDir, file) => path.relative(baseDir, file).split(path.sep).join('/') || '.';
const setting = (context, key) => configValue(context.saved.settingsFile, context.saved.hostFiles, key);

function address(context, port = null) {
  const configured = Number(setting(context, 'server.port'));
  return `http://localhost:${port || (configured > 0 ? configured : 8080)}`;
}

// The sample accounts: of the sample application made just now, and of any application that turns them on.
const sampleAccounts = context => context.project.createdSample
  || (setting(context, 'contexa.iam.seed.accounts.enabled') === 'true' && !setting(context, 'contexa.iam.seed.admin.password'));

// ENFORCE is what the engine does when no file sets a mode.
function modeText(context) {
  const mode = (setting(context, 'contexa.security.zerotrust.mode') || 'ENFORCE').toUpperCase();
  return mode === 'SHADOW' ? t('init.done.mode') : t(mode === 'ENFORCE' ? 'init.done.mode.enforce' : 'init.done.mode.other', mode);
}

// --- before anything changes ----------------------------------------------------------------------

// What is still to be downloaded, in GB. An edition is small where the server takes the base model with it.
const EDITION_GB = { 'merged-4bit': 2.7, gguf: 2.5, adapter: 0.2, 'adapters-4bit': 3 };
const DATABASE_AND_MAIL_GB = 0.6;

function downloadGb({ newModel, services, provider, models, missingModels }) {
  const { vllm, ollama, postgres } = services;
  if (services.bundle) return 0;
  const wanted = missingModels || (ollama ? [...(provider === 'ollama' ? [models.chat] : []), models.embedding] : []);
  const sizes = [
    newModel && !newModel.bundle ? EDITION_GB[newModel.form] : 0,
    vllm && vllm.action === 'create' ? modelServerSpec(vllm.tierSpec, vllm.adapter).approxDownloadGb : 0,
    postgres && postgres.action === 'create' ? DATABASE_AND_MAIL_GB : 0,
    ...wanted.map(model => APPROXIMATE_MODEL_SIZE_GB[model] || 0),
  ];
  return sizes.reduce((sum, size) => sum + (size || 0), 0);
}

// What a person decides by, in a few lines; the whole plan is one answer away.
function printSummary(context) {
  const { project, installRoot, securityMode, securityModeChoice, provider } = context;
  const row = (key, text) => console.log(`    ${chalk.white(pad(t(`init.summary.${key}`), 14))}${text}`);
  const gb = downloadGb(context);
  const outside = { openai: 'OpenAI', anthropic: 'Anthropic', hybrid: 'Anthropic' }[provider];
  console.log(chalk.cyan(`\n  ${t('init.summary.title')}`));
  row('folder', installRoot);
  row('mode', t(`init.ask.mode.${securityMode}`));
  row('model', t(`init.model.${provider}`));
  row('download', gb ? t('init.summary.download.about', Math.ceil(gb)) : t('init.summary.none'));
  row('sent', outside ? t('init.summary.sent.to', outside) : t('init.summary.none'));
  row('undo', t('init.summary.undo.how'));
  const warnings = [
    ...securityModeChoice.warnings.map(key => t(key, ...warningArgs(securityModeChoice, key))),
    ...(project.hostOwnsDatabase === null ? [t('init.plan.hostDatabaseUnknown', project.hostDatabaseReason)] : []),
    ...(context.slow ? [t('init.plan.ollamaSlow')] : []),
  ];
  for (const warning of warnings) console.log(chalk.yellow(`    ! ${warning}`));
  console.log('');
}

// --- the way to the first decision ---------------------------------------------------------------

// Two annotations make the decisions start. Contexa adds the first; the second says what is decided on, which only the
// application's own people know.
function twoAnnotations(mainClass) {
  return [
    ['1. @EnableAISecurity', t('init.two.enable', path.basename(mainClass))],
    ['2. @Protectable', t('init.two.protectable')],
  ];
}

function protectableExample(mainClass) {
  const kotlin = mainClass.endsWith('.kt');
  return [
    `import io.contexa.contexacommon.annotation.Protectable${kotlin ? '' : ';'}`,
    '',
    '@Protectable',
    kotlin ? 'fun findOrder(id: Long): Order { ... }' : 'public Order findOrder(Long id) { ... }',
  ];
}

// The commands that start the application. A folder below the current one reads best as a relative path, anything else
// as absolute. Both sides as real paths, so a symbolic link in either (macOS /var) does not hide the relation.
function startCommands({ project, installRoot }) {
  const real = dir => {
    try { return fs.realpathSync.native(dir); } catch { return dir; }
  };
  const below = relative(real(process.cwd()), real(installRoot));
  const runDir = below.startsWith('..') ? installRoot : below;
  return [...(runDir === '.' ? [] : [`cd ${runDir}`]), ...runCommandText(project).split('\n')];
}

// Each step is one thing the person does: { text, code }. `running`: the application was started by contexa.
function firstSteps(context, { port = null, running = false } = {}) {
  const { project, securityMode, administrator, bootDefaultUser, mailUi, external, mainClass } = context;
  const at = address(context, port);
  const steps = [];
  const step = (key, ...args) => steps.push({ text: t(key, ...args) });
  const code = () => (mailUi ? step('init.step.code', mailUi) : step('init.step.codeMail'));
  const administratorSignsIn = () => {
    if (sampleAccounts(context)) step('init.step.adminSample');
    else if (administrator) step('init.step.admin', administrator.username, administrator.password, credentialsPath());
    else step('init.step.adminOwn');
  };

  if (!running) {
    if (external) step('init.step.dbPassword', external.username, external.url);
    if (!project.createdSample && !context.protects) {
      steps.push({ text: t('init.step.protectable'), code: protectableExample(mainClass) });
    }
    steps.push({ text: t('init.step.run'), code: startCommands(context) });
  }
  step('init.step.open', at);
  if (project.createdSample) {
    step('init.step.sample.signIn');
    step('init.step.sample.document');
    step('init.step.sample.console');
    if (securityMode !== 'full') code();
    step('init.step.sample.decisions');
  } else if (securityMode === 'full') {
    administratorSignsIn();
    code();
    step('init.step.request');
    step('init.step.decisions', `${at}${DECISIONS}`);
  } else {
    if (bootDefaultUser) step('init.step.signInBoot', bootDefaultUser.username, bootDefaultUser.password, credentialsPath());
    else step('init.step.signInOwn');
    step('init.step.request');
    step('init.step.decisions', `${at}${DECISIONS}`);
    administratorSignsIn();
    code();
  }
  return steps;
}

function printSteps(context, options) {
  console.log(chalk.white(`\n  ${t('init.steps.title')}`));
  firstSteps(context, options).forEach(({ text, code }, index) => {
    console.log(chalk.white(`    ${index + 1}. ${text}`));
    for (const line of code || []) console.log(chalk.cyan(line && `         ${line}`));
  });
  console.log(chalk.gray(`\n    ${modeText(context)}`));
}

// The annotated method can be in any module of the build.
const findsProtectable = ({ project, installRoot }) => usesProtectable(project.gradleRootDir || installRoot);

// --- done -----------------------------------------------------------------------------------------

function printChanges({ project, installRoot, mainClass, configPlan, securityMode }) {
  const rel = file => relative(installRoot, file);
  const bullet = text => console.log(chalk.gray(`    - ${text}`));
  console.log(chalk.green(`\n  v ${t('init.done.title')}`));
  if (project.createdSample) {
    bullet(t('init.done.sample', installRoot));
    return;
  }
  // What the installer changed: the three files of the project, nothing hidden.
  bullet(t('init.done.changed.build', rel(project.buildFilePath)));
  if (!project.hasEnableAiSecurity) {
    bullet(t(securityMode === 'full' ? 'init.done.changed.annotationFull' : 'init.done.changed.annotationSandbox',
      rel(mainClass)));
  }
  bullet(t('init.done.changed.config', rel(configPlan.filePath)));
  if (configPlan.importTarget) bullet(t('init.done.changed.import', rel(configPlan.importTarget)));
}

function printReady(context) {
  const { apiKey, securityMode, bootDefaultUser, administrator, external, project,
    provider, models, database, mailUi, ollamaUrl } = context;
  const heading = key => console.log(chalk.white(`\n  ${t(key)}`));
  const row = (labelKey, text) => console.log(`    ${chalk.white(pad(t(labelKey), 12))}${text}`);
  const label = { ollama: 'Ollama', openai: 'OpenAI', anthropic: 'Anthropic' }[provider] || provider;

  // What was set up on this computer, with every value a person might look for. Nothing here has to be typed
  // anywhere: the settings file of the project already holds it.
  heading('init.done.ready');
  // contexa replaces no setting of the application, so an address written there is the one in use.
  if (project.hostConfigKeys.has('contexa.datasource.url')) {
    row('init.done.label.database', t('init.done.ready.databaseOwn', external ? external.url : database.database));
  } else if (external) {
    row('init.done.label.database', t('init.done.ready.databaseExternal', external.url, external.username));
  } else if (database) {
    row('init.done.label.database', t('init.done.ready.database', database.database, database.url));
    row('', t('init.done.ready.databaseLogin', database.username, database.password));
    row('', chalk.gray(t('init.done.ready.databaseNote')));
  }
  if (provider === 'ollama' || (isDedicatedProvider(provider) && !context.dedicatedBaseUrl)) {
    row('init.done.label.model', t('init.done.ready.modelOllama', ollamaUrl || 'http://127.0.0.1:11434', models.chat,
      models.embedding));
  } else if (provider === 'dedicated') {
    const l1Model = (context.dedicatedTierSpec && context.dedicatedTierSpec.l1ModelName) || DEDICATED_MODEL;
    row('init.done.label.model', t('init.done.ready.modelDedicated',
      context.dedicatedBaseUrl, l1Model, models.embedding, context.ollamaEmbeddingUrl || ollamaUrl || 'http://127.0.0.1:11434'));
  } else if (provider === 'hybrid') {
    const l1Model = (context.dedicatedTierSpec && context.dedicatedTierSpec.l1ModelName) || DEDICATED_MODEL;
    const keyWhere = !apiKey || !apiKey.source ? '-'
      : apiKey.source === 'environment' ? t('init.done.apiKey.env', apiKey.env)
        : apiKey.source === 'application' ? t('init.done.apiKey.app')
          : t('init.done.apiKey.file', credentialsPath());
    row('init.done.label.model', t('init.done.ready.modelHybrid',
      context.dedicatedBaseUrl, l1Model, keyWhere, models.embedding, context.ollamaEmbeddingUrl || ollamaUrl || 'http://127.0.0.1:11434'));
  } else {
    const keyWhere = !apiKey || !apiKey.source ? '-'
      : apiKey.source === 'environment' ? t('init.done.apiKey.env', apiKey.env)
        : apiKey.source === 'application' ? t('init.done.apiKey.app')
          : t('init.done.apiKey.file', credentialsPath());
    if (provider === 'openai') {
      row('init.done.label.model', t('init.done.ready.modelOpenAi', label, keyWhere, OPENAI_EMBEDDING_MODEL));
    } else {
      row('init.done.label.model', t('init.done.ready.modelHosted', label, keyWhere, models.embedding,
        ollamaUrl || 'http://127.0.0.1:11434'));
    }
  }
  if (context.dedicatedNext) row('', chalk.yellow(t('init.done.ready.dedicatedNext')));
  if (mailUi) row('init.done.label.inbox', t('init.done.ready.inbox', mailUi));
  row('init.done.label.mode', modeText(context));
  row('init.done.label.sign', t(securityMode === 'full' ? 'init.done.signInContexa' : 'init.done.signInApp'));
  if (administrator || bootDefaultUser || (apiKey && ['entered', 'saved'].includes(apiKey.source))) {
    row('init.done.label.passwords', t('init.done.ready.passwords', credentialsPath()));
  }
}

// Everything at once, for a run without questions: its output is read later, or by somebody else.
async function printDone(context) {
  context.protects = await findsProtectable(context);
  printChanges(context);
  printSteps(context);
  printReady(context);
  console.log(chalk.white(`\n  ${t('init.done.links')}`));
  for (const [key, link] of [['site', 'https://ctxa.ai'], ['docs', t('init.done.links.docsUrl')], ['demo', 'https://demo.ctxa.ai']]) {
    console.log(`    ${chalk.white(pad(t(`init.done.label.${key}`), 12))}${link}`);
  }
  printHelp(context);
}

function printHelp(context) {
  console.log(chalk.gray(`\n  ${t('init.done.generative')}`));
  // A trial needs an application real people use, and a mode that stops nobody.
  const mode = (setting(context, 'contexa.security.zerotrust.mode') || 'ENFORCE').toUpperCase();
  if (!context.project.createdSample && mode === 'SHADOW') console.log(chalk.gray(`  ${t('init.done.trial')}`));
  console.log(chalk.gray(`  ${t('init.done.doctor')}`));
  console.log(chalk.gray(`  ${t('init.done.reset')}`));
}

// --- in a terminal: start the application and stay with it -----------------------------------------

async function askRun(context) {
  const choice = (value, key) => ({ value, label: t(key), note: t(`${key}.note`) });
  // Without its password the database refuses the application, so that comes before the start.
  const waits = Boolean(context.external) && !process.env.CONTEXA_DB_PASSWORD;
  if (context.project.createdSample || context.protects) {
    const [yes, no] = [choice(true, 'init.ask.run.yes'), choice(false, 'init.ask.run.no')];
    return ask('run', t('init.ask.run'), waits ? [no, yes] : [yes, no]);
  }
  console.log(chalk.white(`\n  ${t('init.two.title')}`));
  for (const [name, text] of twoAnnotations(context.mainClass)) console.log(chalk.white(`    ${pad(name, 24)}${text}`));
  console.log('');
  for (const line of protectableExample(context.mainClass)) console.log(chalk.cyan(line && `      ${line}`));
  console.log('');
  const [yes, no] = [choice(true, 'init.ask.protected.yes'), choice(false, 'init.ask.protected.no')];
  return ask('run', t('init.ask.protected'), waits ? [no, yes] : [yes, no]);
}

async function finishInTerminal(context) {
  const { project } = context;
  context.protects = await findsProtectable(context);
  printChanges(context);
  // The addresses and passwords: nothing has to be typed anywhere.
  console.log(chalk.gray(`    - ${t('init.done.where', relative(context.installRoot, context.configPlan.filePath), credentialsPath())}`));
  if (context.dedicatedNext) console.log(chalk.yellow(`    ! ${t('init.done.ready.dedicatedNext')}`));
  printHelp(context);
  console.log('');
  if (!await askRun(context)) {
    context.protects = await findsProtectable(context);
    printSteps(context);
    return;
  }
  context.protects = context.protects || await findsProtectable(context);
  if (!project.createdSample && !context.protects) console.log(chalk.yellow(`\n  ! ${t('init.run.unprotected')}`));
  console.log(chalk.gray(`\n  ${t('init.run.starting', runCommandText(project).split('\n').join(' ; '))}\n`));
  const result = await runApplication(project, {
    // After the last lines of the start, which would push it off the screen.
    onStarted: ({ port }) => setTimeout(() => {
      console.log(chalk.green(`\n  v ${t('init.run.started')}`));
      printSteps(context, { port, running: true });
      console.log(chalk.gray(`    ${t('init.run.stop')}\n`));
    }, 1500),
  });
  if (result.outcome === 'failed') {
    console.log(chalk.red(`\n  x ${t('init.run.failed')}`));
    if (result.summary) console.log(chalk.gray(result.summary.split('\n').map(line => `    ${line}`).join('\n')));
    console.log(chalk.yellow(`  -> ${t(result.hint)}`));
    printSteps(context);
    process.exitCode = 1;
  }
}

module.exports = { DECISIONS, address, finishInTerminal, printDone, printSummary, firstSteps };
