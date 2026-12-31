'use strict';

// `contexa init`: add Contexa to a Spring Boot 4 application and get it running.
//
//   1. Find the application (or create a sample one in an empty folder).
//   2. Check what would stop it before anything is changed: Spring Boot and Java versions,
//      the main class, Docker or an existing PostgreSQL, Ollama or an API key.
//   3. Ask at most one question (the AI model provider) and show the plan.
//   4. Prepare the local services (PostgreSQL, Ollama, models). The project is untouched so far.
//   5. Change the project in one transaction: build file, @EnableAISecurity, Contexa settings.
//      Resolve the dependencies with the project's own build tool; on failure every change is
//      rolled back and the reason shown.
//   6. Offer to start the application and confirm it is up.
//
// Running it again is safe: what is already in place is kept, what is missing is added.

const chalk = require('chalk');
const crypto = require('crypto');
const fs = require('fs-extra');
const inquirer = require('inquirer');
const ora = require('ora');
const path = require('path');
const yaml = require('js-yaml');
const { spawnSync } = require('child_process');
const releaseManifest = require('../../release-manifest.json');
const { t } = require('./i18n');
const { detectSpringProject } = require('./detector');
const {
  INSTALL_MODES,
  acquireInstallLock,
  backupRoot,
  beginInstallTransaction,
  commitInstallTransaction,
  loadManifest,
  manifestPath,
  recordChange,
  recordInstallMetadata,
  releaseInstallLock,
  rollbackInstallTransaction,
  sha256FileSync,
  stateRoot,
} = require('./manifest');
const {
  injectGradleDep,
  injectMavenDep,
  injectSpringAiDeps,
  injectSecurityStarter,
  injectEnableAiSecurity,
  injectSampleProtectable,
} = require('./injector/build');
const {
  planContexaConfig,
  ADMIN_PASSWORD_PROPERTY,
  APP_USER_PASSWORD_PROPERTY,
  buildContexaSettings, hostUsesOpenAi, DEDICATED_MODEL,
  writeContexaConfig,
  providerKey,
  OPENAI_EMBEDDING_MODEL,
} = require('./injector/config');
const { configValue, projectSettings } = require('./project-settings');
const {
  APPROXIMATE_MODEL_SIZE_GB,
  DEFAULT_DEDICATED_EMBEDDING_MODEL,
  DEFAULT_OLLAMA_EMBEDDING_MODEL,
  isDedicatedProvider,
  normalizeProvider,
  ollamaModels,
  usesCpuEmbeddingOllama,
  usesLocalVllm,
  usesOllama,
} = require('./provider');
const {
  catalog, evaluateDedicatedEligibility, graphicsForDecisions, graphicsSummary, probeHardware,
} = require('./hardware-probe');
const local = require('./local-infra');
const { modelToInstall } = require('./model-install');
const { GGUF, activeModel, releaseSource } = require('./model-store');
const { pullOllamaModelWithProgress } = require('./ollama');
const { checkDependencies, runCommandText } = require('./build-tool');
const { hasCredential, readCredential, saveCredential, credentialsPath } = require('./credentials');
const { sampleTarget, createSampleProject } = require('./sample-project');
const { runApplication } = require('./app-runner');
const { chooseSecurityMode, resolveSecurityMode, securityModeLines, warningArgs } = require('./ownership');

const MODE = INSTALL_MODES.NORMAL;

function initError(code, key, ...args) {
  const error = new Error(`${code} ${t(key, ...args)}`);
  error.code = code;
  error.messageKey = key;
  error.messageArgs = args;
  return error;
}

function isInteractive(opts) {
  return !opts.yes && process.stdin.isTTY === true && process.stdout.isTTY === true;
}

function relative(baseDir, file) {
  return path.relative(baseDir, file).split(path.sep).join('/') || '.';
}

function step(text) {
  return ora({ text, discardStdin: false }).start();
}

// --- 1. the application ---------------------------------------------------------------------

// A build file that cannot be parsed is reported as such, before anything is changed.
async function detectProject(dir) {
  try {
    return await detectSpringProject(dir, { probeDocker: false });
  } catch (error) {
    if (/malformed|unexpected|unclosed/i.test(error.message || '')) {
      throw initError('INVALID_BUILD_FILE', 'init.error.invalidBuildFile', error.message);
    }
    throw error;
  }
}

// The modules of a build as a short list for a message: the first few by name, the rest as a count.
function moduleList(dir, modules, limit = 6) {
  const names = modules.map(module => relative(dir, module));
  return names.length <= limit ? names.join(', ') : `${names.slice(0, limit).join(', ')} +${names.length - limit}`;
}

// `beforeSample(target)`: what would stop init later on is found out before the sample application is made.
async function findApplication(opts, interactive, beforeSample = async () => {}) {
  let dir = path.resolve(opts.dir || process.cwd());
  let project = await detectProject(dir);

  if (project.ambiguousModules.length > 0) {
    if (!interactive) {
      throw initError('MODULE_AMBIGUOUS', 'init.error.moduleAmbiguous',
        project.ambiguousModules.map(module => relative(dir, module)).join(', '));
    }
    const { module } = await inquirer.prompt([{
      type: 'rawlist',
      name: 'module',
      message: t('init.prompt.module'),
      choices: project.ambiguousModules.map(module => ({ name: relative(dir, module), value: module })),
    }]);
    project = await detectProject(module);
  }

  // A build with Spring Boot modules of which none is an application (a library build, or the source of Contexa
  // itself): there is nothing to attach Contexa to. Said plainly, with the way on; in a terminal the sample
  // application is offered, in a script it is not made without being asked.
  if (project.noApplication) {
    const key = project.contexaSource ? 'contexaSource' : 'noApplication';
    const modules = moduleList(dir, project.noApplication);
    if (!interactive) {
      throw initError(project.contexaSource ? 'CONTEXA_SOURCE' : 'NO_APPLICATION', `init.error.${key}`, modules);
    }
    console.log(chalk.yellow(`  ${t(`init.${key}.info`, modules)}`));
  }

  if (!project.isSpring) {
    if (project.buildTool && !project.noApplication) {
      throw initError('SPRING_BOOT_REQUIRED', 'init.error.notSpringBoot', relative(dir, project.buildFilePath));
    }
    const target = await sampleTarget(dir);
    if (!project.noApplication) console.log(chalk.yellow(`  ${t('init.sample.none')}`));
    let create = !interactive;
    if (interactive) {
      ({ create } = await inquirer.prompt([{
        type: 'confirm',
        name: 'create',
        message: t('init.sample.confirm', target),
        default: true,
      }]));
    }
    if (!create) throw initError('CANCELLED', 'init.cancelled');
    await beforeSample(target);
    const sample = await createSampleProject(target);
    console.log(chalk.green(`  v ${t('init.sample.created', sample.projectDir)}`));
    dir = sample.projectDir;
    project = await detectProject(dir);
    project.createdSample = true;
    project.sampleControllerPath = sample.sampleControllerPath;
  }
  return { installRoot: dir, project };
}

// --- 2. checks before any change ------------------------------------------------------------

// The Java the Gradle and Maven wrappers run on: JAVA_HOME when set, otherwise java on PATH.
function javaExecutable() {
  const home = process.env.JAVA_HOME;
  if (home) {
    const candidate = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'java';
}

function javaMajorVersion() {
  // Test hook: the Java version without running java.
  if (process.env.CONTEXA_TEST_JAVA_VERSION) return Number(process.env.CONTEXA_TEST_JAVA_VERSION) || null;
  const result = spawnSync(javaExecutable(), ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (result.error || result.status !== 0) return null;
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  const match = text.match(/version "(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  const major = Number(match[1]);
  return major === 1 ? Number(match[2]) : major;
}

// Spring Boot versions Contexa starts on: every 4.x line. The application's Spring Boot dependency management
// decides the Spring Framework, Spring Security and Spring Data versions, and Contexa uses only what every 4.x line has.
function bootSupport(version) {
  const match = String(version || '').match(/^(\d+)\.\d+/);
  if (!match) return 'unknown';
  const major = Number(match[1]);
  if (major < 4) return 'too-old';
  if (major > 4) return 'too-new';
  return 'supported';
}

function checkProject(project, java = javaMajorVersion()) {
  const warnings = [];
  const version = project.springBootVersion;
  if (version) {
    const support = bootSupport(version);
    if (support === 'too-new') throw initError('SPRING_BOOT_UNSUPPORTED', 'init.error.boot4', version);
    if (support === 'too-old') throw initError('SPRING_BOOT_TOO_OLD', 'init.error.bootOld', version);
  } else {
    warnings.push(t('init.warn.bootUnknown'));
  }
  if (java === null) throw initError('JAVA_REQUIRED', 'init.error.javaMissing');
  if (java < 17) warnings.push(t('init.warn.javaOld', java));
  if (project.mainApplicationCandidates.length === 0) {
    throw initError('MAIN_CLASS_MISSING', 'init.error.mainClassMissing');
  }
  return { warnings, java };
}

async function chooseMainClass(project, installRoot, interactive) {
  const candidates = project.mainApplicationCandidates;
  if (candidates.length === 1 || project.hasEnableAiSecurity) return candidates[0];
  if (!interactive) {
    throw initError('MAIN_CLASS_AMBIGUOUS', 'init.error.mainClassAmbiguous',
      candidates.map(file => relative(installRoot, file)).join(', '));
  }
  const { file } = await inquirer.prompt([{
    type: 'rawlist',
    name: 'file',
    message: t('init.prompt.mainClass'),
    choices: candidates.map(candidate => ({ name: relative(installRoot, candidate), value: candidate })),
  }]);
  return file;
}

// --- 3. the one question --------------------------------------------------------------------

// `serverReady`: the model server and its base model are on this computer already, so no room for them is asked for.
function resolveDedicatedContext(opts, installRoot, interactive, previousProvider = null, serverReady = false) {
  const remoteLlmUrl = opts.llmUrl ? String(opts.llmUrl).trim().replace(/\/+$/, '') : null;
  // Without a question a project keeps the model it was set up with, so the hardware for that one is looked at too.
  const wanted = normalizeProvider(opts.provider) || previousProvider || 'ollama';
  const hardware = interactive || wanted === 'ollama' || (isDedicatedProvider(wanted) && !remoteLlmUrl)
    ? probeHardware({ targetDir: installRoot }) : null;
  if (hardware && serverReady) hardware.diskFreeGb = null;
  if (remoteLlmUrl) {
    return {
      remoteLlmUrl,
      hardware,
      eligibility: {
        eligible: true,
        tier: 'remote_vllm',
        tierSpec: { ...catalog.tiers.vllm_gpu_16g, id: 'remote_vllm', embeddingCpuOnly: false },
        reasonCode: 'OK_REMOTE_LLM_URL',
        summary: `remote sLLM (${remoteLlmUrl})`,
        recommendedSpec: null,
      },
    };
  }
  return { remoteLlmUrl: null, hardware, eligibility: hardware && evaluateDedicatedEligibility(hardware) };
}

const MODEL_NOT_INSTALLED = {
  code: 'DEDICATED_MODEL_NOT_INSTALLED', error: 'init.error.dedicatedNotInstalled',
};
const MODEL_NOT_PUBLISHED = {
  code: 'DEDICATED_MODEL_NOT_PUBLISHED', error: 'init.error.dedicatedNotPublished', choice: 'init.prompt.provider.notPublished',
};

// Why the dedicated model cannot be used on a computer that could run it, or null. Its model server has nothing to serve before
// `contexa model install` has put an edition in place; on a Mac Ollama runs it from a file of its own, and there is nothing to
// download before that file is published.
function modelProblem(dedicatedContext) {
  const spec = dedicatedContext.eligibility && dedicatedContext.eligibility.tierSpec;
  const { model } = dedicatedContext;
  const isFile = Boolean(model && model.form === GGUF);
  if (spec && spec.engine === 'ollama') {
    if (isFile) return null;
    return Object.keys(catalog.adapter.release.gguf).length ? MODEL_NOT_INSTALLED : MODEL_NOT_PUBLISHED;
  }
  return (!model || isFile) && usesLocalVllm('dedicated', spec, dedicatedContext.remoteLlmUrl) ? MODEL_NOT_INSTALLED : null;
}

// The dedicated model on a server of its own takes Spring AI's OpenAI connection. An application that uses it for its own
// model keeps it: nothing is written and init says why.
function refuseSharedOpenAiConnection(provider, dedicatedContext) {
  const spec = isDedicatedProvider(provider) ? dedicatedContext.eligibility.tierSpec : null;
  if (spec && spec.engine === 'vllm' && dedicatedContext.openAiInUse) {
    throw initError('DEDICATED_OPENAI_IN_USE', 'init.error.dedicatedOpenAiInUse');
  }
}

// Whether the application's own files use Spring AI's OpenAI connection for a model of the application. A connection that names
// the Contexa model is the one contexa sets up, written by hand.
function openAiInUse(project, hostFiles) {
  if (!hostUsesOpenAi(project.hostConfigKeys)) return false;
  return !['spring.ai.openai.chat.options.model', 'spring.ai.openai.chat.model']
    .some(key => configValue(null, hostFiles, key) === DEDICATED_MODEL);
}

// The model that decides runs on a graphics card or somewhere else, never on the processor of this computer. A project that was set
// up with Ollama before keeps it, and is told how slow that is. Without a question a new project gets the Contexa model when this
// computer has it (or --llm-url names a server of it), and a general model in Ollama otherwise. In a terminal the model can be chosen
// before it is on this computer: init then installs the published edition, after the plan was agreed to. A script downloads nothing
// of that size unasked: it is told the command that installs it.
async function chooseProvider(opts, previous, interactive, dedicatedContext) {
  const { hardware, eligibility } = dedicatedContext;
  const problem = eligibility && eligibility.eligible ? modelProblem(dedicatedContext) : null;
  const ollamaDecides = previous === 'ollama' || Boolean(hardware && graphicsForDecisions(hardware));
  const dedicatedReady = Boolean(eligibility && eligibility.eligible) && !problem && !dedicatedContext.openAiInUse;
  const asked = normalizeProvider(opts.provider)
    || (interactive ? null : previous || (dedicatedReady ? 'dedicated' : 'ollama'));
  if (asked) {
    if (isDedicatedProvider(asked) && !eligibility.eligible) {
      throw initError('DEDICATED_HARDWARE_INELIGIBLE', 'init.error.dedicatedIneligible', eligibility.summary, eligibility.recommendedSpec);
    }
    if (isDedicatedProvider(asked) && problem && !(interactive && problem === MODEL_NOT_INSTALLED)) {
      throw initError(problem.code, problem.error);
    }
    if (asked === 'ollama' && !ollamaDecides) {
      throw initError('LOCAL_MODEL_NEEDS_GRAPHICS_CARD', 'init.error.localNeedsCard', graphicsSummary(hardware));
    }
    return asked;
  }
  const installs = problem === MODEL_NOT_INSTALLED;
  const usable = eligibility.eligible && (!problem || installs);
  const contexaChoices = [
    { name: t('init.prompt.provider.dedicated', eligibility.summary), value: 'dedicated',
      blocked: problem ? t(problem.choice)
        : t('init.prompt.provider.dedicatedDisabled', eligibility.recommendedSpec) },
    { name: t('init.prompt.provider.hybrid', eligibility.summary), value: 'hybrid',
      blocked: problem ? t(problem.choice)
        : t('init.prompt.provider.hybridDisabled', eligibility.recommendedSpec) },
  ];
  const onCard = Boolean(graphicsForDecisions(hardware));
  const selectable = [
    ...(usable ? contexaChoices.map(({ name, value }) => ({
      name: installs ? `${name} - ${t('init.prompt.provider.installs')}` : name, value,
    })) : []),
    ...(ollamaDecides ? [{ name: t(onCard ? 'init.prompt.provider.ollama' : 'init.prompt.provider.ollamaKept'), value: 'ollama' }] : []),
    { name: t('init.prompt.provider.openai'), value: 'openai' },
    { name: t('init.prompt.provider.anthropic'), value: 'anthropic' },
  ];
  // A rawlist numbers only the selectable choices and does not draw a disabled reason, so a model this computer
  // cannot run is shown as a line with its reason above the numbered list, and the default counts selectable choices.
  const unusable = [
    ...(usable ? [] : contexaChoices.map(({ name, blocked }) => `${name} - ${blocked}`)),
    ...(ollamaDecides ? [] : [t('init.prompt.provider.ollamaDisabled')]),
    ...(onCard ? [] : [t('init.prompt.provider.noCard', graphicsSummary(hardware))]),
  ];
  const preferred = [previous, 'dedicated', 'ollama'].map(value => selectable.findIndex(choice => choice.value === value))
    .find(index => index >= 0);
  const { provider } = await inquirer.prompt([{
    type: 'rawlist',
    name: 'provider',
    message: t('init.prompt.provider'),
    default: preferred || 0,
    choices: [...unusable.map(line => new inquirer.Separator(line)), ...selectable],
  }]);
  return provider;
}

// The admin-console account (the example application has the sample accounts). Contexa creates it
// at the first start from contexa.iam.seed.admin.password; the password is made once and kept with
// the API keys, outside the project, so a deployment without that file never gets this account.
// Under FULL it signs in on Contexa's sign-in page; under SANDBOX the console at /contexa/admin signs
// in Contexa's administrators only, apart from the application's accounts. Either way the password
// is followed by a code by mail or a passkey. An application that configures Contexa's seed
// accounts itself is left to its own settings.
async function planAdministrator(project) {
  if (project.createdSample) return null;
  for (const key of project.hostConfigKeys) {
    if (key.startsWith('contexa.iam.seed.admin.') || key === 'contexa.iam.seed.accounts.enabled') return null;
  }
  const saved = await readCredential(ADMIN_PASSWORD_PROPERTY);
  return { username: 'admin', password: saved || generatePassword(), saved: !!saved };
}

// An application that keeps its own sign-in (SANDBOX) with a SecurityFilterChain of its own and
// relies on Spring Boot's default user (the password Spring Boot logs at the start) would lose it
// with Contexa: Spring Boot does not create the user once the OAuth2 classes of the starter are on
// the classpath, and with Contexa's delegating password encoder it would store a generated password
// that no sign-in can match. So the user is kept with a password made once and kept outside
// the project, like the admin-console password. Applications with users of their own, with OAuth2
// or SAML of their own, or with spring.security.user.* set are left alone, and so is an application
// without a chain of its own: in SANDBOX Contexa then puts its isolation chain in place, which lets
// every request through, so nobody signs in with that user.
async function planBootDefaultUser(project, securityMode) {
  if (securityMode !== 'sandbox' || !project.hasHostSecurityFilterChain) return null;
  if (project.hostDefinesUsers || project.hostSecurityAlternative) return null;
  if ([...project.hostConfigKeys].some(key => key.startsWith('spring.security.user.'))) return null;
  const saved = await readCredential(APP_USER_PASSWORD_PROPERTY);
  const password = saved ? saved.replace(/^\{noop\}/, '') : generatePassword();
  return { username: 'user', password, saved: !!saved };
}

// Letters and digits that cannot be mistaken for each other when typed from the screen.
function generatePassword(length = 16) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from({ length }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
}

// API key for OpenAI / Anthropic: set in the application, an environment variable, a key saved
// earlier, or entered now (then kept outside the project).
async function ensureApiKey(provider, project, interactive) {
  const key = providerKey(provider);
  if (!key) return { source: null };
  if (project.hostConfigKeys.has(key.property)) return { source: 'application' };
  if (process.env[key.env]) return { source: 'environment', env: key.env };
  if (await hasCredential(key.property)) return { source: 'saved' };
  if (!interactive) throw initError('API_KEY_REQUIRED', 'init.error.apiKeyMissing', key.env);
  const { value } = await inquirer.prompt([{
    type: 'password',
    name: 'value',
    mask: '*',
    message: t('init.prompt.apiKey', provider === 'openai' ? 'OpenAI' : 'Anthropic'),
    validate: input => (String(input).trim().length >= 10 ? true : t('init.prompt.apiKey.invalid')),
  }]);
  return { source: 'entered', property: key.property, value: String(value).trim() };
}

// --- local services -------------------------------------------------------------------------

function localProblemError(problem) {
  const error = initError(problem.code, `init.problem.${problem.code}`, ...(problem.args || []));
  error.hintKey = `init.problem.${problem.code}.hint`;
  return error;
}

// The dedicated model where Ollama runs it: it is put there from the edition's file and never downloaded by its name.
const runsInOllama = (provider, tierSpec) => isDedicatedProvider(provider) && Boolean(tierSpec && tierSpec.engine === 'ollama');

// Whether the model that decides runs in Ollama: a general one, or the Contexa model from its file.
const decidesInOllama = (provider, tierSpec) => provider === 'ollama' || runsInOllama(provider, tierSpec);

async function resolveLocalServices(opts, provider, interactive, previous, dedicatedContext) {
  const tierSpec = dedicatedContext.eligibility ? dedicatedContext.eligibility.tierSpec : null;
  const { remoteLlmUrl } = dedicatedContext;
  for (;;) {
    const graphics = decidesInOllama(provider, tierSpec) ? graphicsForDecisions(dedicatedContext.hardware) : null;
    const external = opts.dbUrl ? {
      url: opts.dbUrl,
      username: opts.dbUsername || 'contexa',
      password: null,
    } : null;
    const plan = await local.planLocalServices({
      needOllama: usesOllama(provider, tierSpec),
      // A project that runs on an Ollama in Docker already is not asked for another one.
      decidesOn: previous === 'ollama' && graphics === 'native' ? null : graphics,
      needOllamaCpu: usesCpuEmbeddingOllama(provider, tierSpec),
      needVllm: usesLocalVllm(provider, tierSpec, remoteLlmUrl),
      vllmTierSpec: tierSpec,
      vllmAdapter: dedicatedContext.model,
      needPostgres: !external,
      // Contexa's one-time codes need a mailbox: the second sign-in step of its console in both modes and of its
      // sign-in under FULL, the step-up of a CHALLENGE under SANDBOX.
      wantMail: true,
    });
    if (plan.problems.length === 0) {
      const slow = decidesInOllama(provider, tierSpec) && (!graphics || (plan.ollama.mode === 'docker' && !plan.ollama.card));
      return { plan, external, slow };
    }
    const problem = plan.problems[0];
    if (!interactive) throw localProblemError(problem);
    const choices = [];
    if (problem.code === 'DOCKER_STOPPED') {
      choices.push({ name: t('init.problem.retryDocker'), value: 'retry' });
    }
    if (['OLLAMA_MISSING', 'OLLAMA_NOT_ON_CARD'].includes(problem.code)) {
      choices.push({ name: t('init.problem.retryOllama'), value: 'retry' });
      if (provider === 'ollama') choices.push({ name: t('init.problem.useOpenAi'), value: 'openai' });
    }
    if (['DOCKER_MISSING', 'DOCKER_STOPPED', 'DOCKER_COMPOSE_MISSING'].includes(problem.code) && !external) {
      choices.push({ name: t('init.problem.ownPostgres'), value: 'own-db' });
    }
    choices.push({ name: t('init.problem.cancel'), value: 'cancel' });
    console.log(chalk.yellow(`\n  ! ${t(`init.problem.${problem.code}`, ...(problem.args || []))}`));
    console.log(chalk.gray(`    ${t(`init.problem.${problem.code}.hint`)}`));
    const { action } = await inquirer.prompt([{
      type: 'rawlist', name: 'action', message: t('init.problem.question'), choices,
    }]);
    if (action === 'cancel') throw initError('CANCELLED', 'init.cancelled');
    if (action === 'openai') return { switchProvider: 'openai' };
    // Docker says only while it runs whether its containers reach the graphics card.
    if (action === 'retry' && dedicatedContext.hardware) {
      dedicatedContext.hardware = { ...probeHardware(), diskFreeGb: dedicatedContext.hardware.diskFreeGb };
    }
    if (action === 'own-db') {
      const answers = await inquirer.prompt([
        {
          type: 'input', name: 'url', message: t('init.prompt.dbUrl'),
          validate: input => (/^jdbc:postgresql:\/\/.+/.test(String(input).trim()) ? true : t('init.prompt.dbUrl.invalid')),
        },
        { type: 'input', name: 'username', message: t('init.prompt.dbUsername'), default: 'contexa' },
      ]);
      opts.dbUrl = answers.url.trim();
      opts.dbUsername = answers.username.trim();
    }
  }
}

async function prepareLocalServices(plan, project, installRoot, provider, models, dedicatedTierSpec = null, dedicatedModel = null) {
  const starting = (plan.postgres && plan.postgres.action !== 'reuse')
    || (plan.ollama && plan.ollama.mode === 'docker' && plan.ollama.action !== 'reuse')
    || (plan.ollamaCpu && plan.ollamaCpu.action !== 'reuse')
    || (plan.vllm && plan.vllm.action !== 'reuse');
  const spinner = step(plan.bundle ? t('models.step.startingFromBundle')
    : starting ? t('init.step.startingServices') : t('init.step.checkingServices'));
  let endpoints;
  try {
    endpoints = await local.startLocalServices(plan);
    spinner.succeed(starting ? t('init.step.servicesStarted') : t('init.step.servicesReady'));
  } catch (error) {
    spinner.fail(t('init.step.servicesFailed'));
    throw error;
  }
  let database = null;
  if (plan.postgres) {
    const dbSpinner = step(t('init.step.database'));
    try {
      database = await local.ensureProjectDatabase(installRoot, project.projectName);
      dbSpinner.succeed(t(database.created ? 'init.step.databaseCreated' : 'init.step.databaseReady', database.database));
    } catch (error) {
      dbSpinner.fail(t('init.step.databaseFailed'));
      throw error;
    }
  }
  const ollamaTargets = [];
  if (endpoints.ollamaBaseUrl) {
    if (runsInOllama(provider, dedicatedTierSpec)) {
      const modelSpinner = step(t('models.step.fileRunning', dedicatedModel.edition));
      try {
        await local.runModelFile(endpoints.ollamaBaseUrl, models.chat, dedicatedModel);
        modelSpinner.succeed(t('models.step.fileRuns', dedicatedModel.edition));
      } catch (error) {
        modelSpinner.fail(t('models.step.fileFailed', dedicatedModel.edition));
        throw initError('MODEL_NOT_TAKEN', 'models.error.fileNotTaken', error.message);
      }
    }
    ollamaTargets.push({
      baseUrl: endpoints.ollamaBaseUrl,
      wanted: provider === 'ollama' ? [models.chat, models.embedding] : [models.embedding],
    });
  }
  if (endpoints.ollamaCpuBaseUrl) {
    ollamaTargets.push({
      baseUrl: endpoints.ollamaCpuBaseUrl,
      wanted: [models.embedding],
    });
  }
  for (const target of ollamaTargets) {
    const missing = await local.missingModels(target.baseUrl, target.wanted);
    const port = Number(new URL(target.baseUrl).port || 11434);
    for (const model of missing) {
      const label = t('init.step.model', model);
      const modelSpinner = step(label);
      try {
        await pullOllamaModelWithProgress(port, model, modelSpinner, label, { timeoutMs: 60 * 60 * 1000 });
        modelSpinner.succeed(t('init.step.modelReady', model));
      } catch (error) {
        modelSpinner.fail(t('init.step.modelFailed', model));
        throw initError('MODEL_DOWNLOAD_FAILED', 'init.error.modelDownload', model, error.message);
      }
    }
  }
  return { endpoints, database };
}

// --- plan ------------------------------------------------------------------------------------

// Who runs the model that decides when it is not this computer; with hybrid, the second look.
const HOSTED_MODELS = Object.freeze({ openai: 'OpenAI', anthropic: 'Anthropic', hybrid: 'Anthropic' });

function printPlan(context) {
  const { project, installRoot, mainClass, securityMode, configPlan, provider, services, external, models, apiKey } = context;
  const out = line => console.log(chalk.gray(`    - ${line}`));
  console.log(chalk.cyan(`\n  ${t('init.plan.title')}`));
  console.log(chalk.white(`  ${t('init.plan.project')}`));
  out(t('init.plan.build', relative(installRoot, project.buildFilePath)));
  if (!project.hasEnableAiSecurity) {
    out(t(securityMode === 'full' ? 'init.plan.annotationFull' : 'init.plan.annotationSandbox',
      relative(installRoot, mainClass)));
  }
  if (context.securityModeChoice) {
    // The security mode, why, and who does what, before anything changes.
    const resolved = context.securityModeChoice;
    console.log(chalk.white(`  ${t('ownership.title')}`));
    for (const line of securityModeLines(resolved)) out(line);
    for (const warning of resolved.warnings) {
      console.log(chalk.yellow(`    ! ${t(warning, ...warningArgs(resolved, warning))}`));
    }
  }
  const configKey = editedSinceLastInit(context.existing, installRoot, configPlan.filePath) ? 'init.plan.configKept'
    : fs.existsSync(configPlan.filePath) ? 'init.plan.configUpdate' : 'init.plan.config';
  out(t(configKey, relative(installRoot, configPlan.filePath)));
  if (configPlan.importTarget) out(t('init.plan.import', relative(installRoot, configPlan.importTarget)));
  else out(t('init.plan.hostConfigKept'));
  if (project.hostOwnsDatabase === null) {
    console.log(chalk.yellow(`    ! ${t('init.plan.hostDatabaseUnknown', project.hostDatabaseReason)}`));
  }
  console.log(chalk.white(`  ${t('init.plan.computer')}`));
  if (external) {
    out(t('init.plan.externalDb', external.url));
  } else if (services.postgres) {
    out(t(services.postgres.action === 'create' ? 'init.plan.postgresCreate'
      : services.postgres.action === 'start' ? 'init.plan.postgresStart' : 'init.plan.postgresReuse',
    services.postgres.port));
    out(t('init.plan.database'));
  }
  if (context.newModel) out(t('models.plan.install', context.newModel.edition, context.newModel.from));
  if (runsInOllama(provider, context.dedicatedTierSpec)) out(t('models.plan.mac'));
  if (HOSTED_MODELS[provider]) out(t('init.plan.sentTo', HOSTED_MODELS[provider]));
  if (context.remoteLlmUrl) {
    out(t('init.plan.vllmRemote', context.remoteLlmUrl));
  } else if (services.vllm) {
    if (services.vllm.action === 'create') {
      out(services.bundle ? t('models.plan.serverFromBundle', services.vllm.baseUrl)
        : t('init.plan.vllmCreate', services.vllm.baseUrl,
          local.modelServerSpec(services.vllm.tierSpec, services.vllm.adapter).approxDownloadGb));
    } else if (services.vllm.action === 'replace') {
      out(t('init.plan.vllmReplace', services.vllm.baseUrl));
    } else if (services.vllm.action === 'start') {
      out(t('init.plan.vllmStart', services.vllm.baseUrl));
    } else {
      out(t('init.plan.vllmReuse', services.vllm.baseUrl));
    }
  }
  if (services.ollamaCpu) {
    out(t(services.ollamaCpu.action === 'create' ? 'init.plan.ollamaCpuCreate' : 'init.plan.ollamaCpuReuse',
      services.ollamaCpu.baseUrl));
  }
  if (services.ollama) {
    out(t(services.ollama.mode === 'native' ? 'init.plan.ollamaNative'
      : services.ollama.action === 'create' ? 'init.plan.ollamaCreate'
        : services.ollama.action === 'start' ? 'init.plan.ollamaStart'
          : services.ollama.action === 'replace' ? 'init.plan.ollamaCard' : 'init.plan.ollamaReuse',
    services.ollama.baseUrl));
    if (context.slow) console.log(chalk.yellow(`    ! ${t('init.plan.ollamaSlow')}`));
    const needsChat = provider === 'ollama';
    const wanted = needsChat ? [models.chat, models.embedding] : [models.embedding];
    const toDownload = Array.isArray(context.missingModels) ? context.missingModels : wanted;
    if (toDownload.length === 0) {
      out(t('init.plan.modelsPresent', wanted.join(', ')));
    } else {
      const size = toDownload.reduce((sum, model) => sum + (APPROXIMATE_MODEL_SIZE_GB[model] || 0), 0);
      out(t('init.plan.models', toDownload.join(', '), size ? `~${size.toFixed(1)} GB` : '?'));
    }
  }
  if (services.mail) {
    out(t(services.mail.action === 'create' ? 'init.plan.mailCreate' : 'init.plan.mailReuse',
      `http://127.0.0.1:${services.mail.uiPort}`));
  }
  if (context.administrator) {
    out(t(context.administrator.saved ? 'init.plan.adminReuse' : 'init.plan.adminCreate', credentialsPath()));
  }
  if (context.bootDefaultUser) out(t('init.plan.bootUser', credentialsPath()));
  if (apiKey && apiKey.source === 'entered') out(t('init.plan.apiKeySaved', credentialsPath()));
  if (apiKey && apiKey.source === 'environment') out(t('init.plan.apiKeyEnv', apiKey.env));
  console.log(chalk.gray(`  ${t('init.plan.undo')}`));
}

// --- 5. project changes ---------------------------------------------------------------------

function aiProviderArtifacts(provider, dedicatedBaseUrl = null, hybridL2Provider = 'anthropic') {
  if (provider === 'dedicated') {
    return dedicatedBaseUrl ? ['openai', 'ollama'] : ['ollama'];
  }
  if (provider === 'hybrid') {
    const l2 = hybridL2Provider === 'openai' ? 'openai' : 'anthropic';
    return dedicatedBaseUrl ? ['openai', l2, 'ollama'] : ['ollama', l2];
  }
  return provider === 'anthropic' ? ['anthropic', 'ollama'] : [provider];
}

async function applyProjectChanges(context) {
  const { installRoot, project, mainClass, securityMode, configPlan, settings, provider, dedicatedBaseUrl } = context;
  const plannedFiles = [
    { filePath: project.buildFilePath, kind: 'build-file' },
    { filePath: configPlan.filePath, kind: 'contexa-config' },
  ];
  if (!project.hasEnableAiSecurity) plannedFiles.push({ filePath: mainClass, kind: 'application-source' });
  if (project.createdSample && project.sampleControllerPath) {
    plannedFiles.push({ filePath: project.sampleControllerPath, kind: 'application-source' });
  }
  if (configPlan.importTarget) plannedFiles.push({ filePath: configPlan.importTarget, kind: 'config-import' });

  const transactionId = await beginInstallTransaction(installRoot, {
    projectName: project.projectName,
    integrationMode: 'merge',
    infra: 'skip',
    aiSecurityRequested: true,
  }, MODE, plannedFiles);
  try {
    const options = { mode: MODE, targetModule: relative(installRoot, project.projectDir) };
    const spinner = step(t('init.step.build'));
    const starterAdded = project.buildTool === 'maven'
      ? await injectMavenDep(project.buildFilePath, options)
      : await injectGradleDep(project.buildFilePath, options);
    const aiAdded = await injectSpringAiDeps(project.buildFilePath, aiProviderArtifacts(provider, dedicatedBaseUrl), options);
    const securityAdded = await injectSecurityStarter(project.buildFilePath, options);
    if (starterAdded || aiAdded || securityAdded) {
      await recordChange(installRoot, project.buildFilePath, { kind: 'build-file', reason: 'Contexa dependencies' }, MODE);
    }
    spinner.succeed(t(starterAdded || aiAdded || securityAdded ? 'init.step.buildDone' : 'init.step.buildPresent',
      relative(installRoot, project.buildFilePath)));

    if (!project.hasEnableAiSecurity) {
      const annotation = step(t('init.step.annotation'));
      const result = await injectEnableAiSecurity(installRoot, {
        mode: MODE,
        securityMode,
        mainApplicationCandidates: [mainClass],
      });
      if (result.changed) {
        await recordChange(installRoot, result.filePath, { kind: 'application-source', reason: '@EnableAISecurity' }, MODE);
      }
      annotation.succeed(t('init.step.annotationDone', relative(installRoot, result.filePath)));
    }

    if (project.createdSample && project.sampleControllerPath) {
      const sampleProtectable = await injectSampleProtectable(project.sampleControllerPath);
      if (sampleProtectable.changed) {
        await recordChange(installRoot, sampleProtectable.filePath, {
          kind: 'application-source',
          reason: '@Protectable',
        }, MODE);
      }
    }

    const config = step(t('init.step.config'));
    if (editedSinceLastInit(context.existing, installRoot, configPlan.filePath)) {
      // The user changed the settings file after the last init; their version stays. What this
      // run would set differently (another model provider, a new database) is listed, so it can
      // be changed by hand instead of being lost silently.
      const differences = settingsDifferences(context.existing, installRoot, configPlan.filePath, settings);
      if (differences.length === 0) {
        config.info(t('init.step.configKept', relative(installRoot, configPlan.filePath)));
      } else {
        config.warn(t('init.step.configKeptDiffers', relative(installRoot, configPlan.filePath)));
        for (const line of differences) console.log(chalk.yellow(`      ${line}`));
      }
    } else {
      await writeContexaConfig(configPlan, settings);
      await recordChange(installRoot, configPlan.filePath, { kind: 'contexa-config', generated: true, reason: 'Contexa settings' }, MODE);
      if (configPlan.importTarget) {
        await recordChange(installRoot, configPlan.importTarget, { kind: 'config-import', reason: 'spring.config.import' }, MODE);
      }
      config.succeed(t('init.step.configDone', relative(installRoot, configPlan.filePath)));
    }

    // The dependencies have to resolve with the project's own repositories; otherwise the first
    // build would fail, so nothing is kept.
    const check = step(t('init.step.dependencies'));
    const result = await checkDependencies(project);
    if (result.skipped) {
      check.warn(t('init.step.dependenciesSkipped'));
    } else if (!result.ok) {
      check.fail(t('init.step.dependenciesFailed'));
      const starterMissing = result.problems.some(problem => problem.startsWith(`${releaseManifest.starter.groupId}:`));
      const error = initError(starterMissing ? 'STARTER_UNAVAILABLE' : 'DEPENDENCY_RESOLUTION_FAILED',
        starterMissing ? 'init.error.starterUnavailable' : 'init.error.dependencies',
        result.problems.join(', ') || '-');
      if (result.problems.length === 0) error.detail = result.tail;
      throw error;
    } else {
      check.succeed(t('init.step.dependenciesDone'));
    }
    await commitInstallTransaction(installRoot, transactionId, MODE);
  } catch (caught) {
    const error = friendlyFileError(caught);
    const rollback = await rollbackInstallTransaction(installRoot, transactionId, MODE, { failures: [] });
    if (rollback.rolledBack) {
      console.log(chalk.yellow(`  ! ${t('init.rolledBack')}`));
    } else {
      error.message = `${error.message}; ${t('init.rollbackFailed', rollback.failures.join('; '))}`;
    }
    throw error;
  }
}

// Settings this run changes compared with what the last init wrote (another model provider, a
// new database) and that the kept file does not have yet. Values the last init wrote too are the
// user's business: what they changed there by hand is never listed.
function settingsDifferences(manifest, installRoot, filePath, settings) {
  const flatten = (node, prefix, out) => {
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      for (const [key, value] of Object.entries(node)) flatten(value, prefix ? `${prefix}.${key}` : key, out);
    } else if (prefix) {
      out[prefix] = node;
    }
    return out;
  };
  const read = file => {
    try {
      return flatten(yaml.load(fs.readFileSync(file, 'utf8')) || {}, '', {});
    } catch {
      return null;
    }
  };
  const entry = manifest && Array.isArray(manifest.files)
    ? manifest.files.find(file => file.relativePath === relative(installRoot, filePath)) : null;
  const last = entry && entry.appliedRelativePath
    ? read(path.join(backupRoot(installRoot, MODE), entry.appliedRelativePath)) : null;
  const current = read(filePath) || {};
  const same = (left, right) => String(left) === String(right);
  return Object.entries(flatten(settings, '', {}))
    .filter(([key, value]) => !(last && key in last && same(last[key], value)))
    .filter(([key, value]) => !(key in current && same(current[key], value)))
    .map(([key, value]) => `${key}: ${value}`);
}

// True when a file the last init wrote has been changed by hand since.
function editedSinceLastInit(manifest, installRoot, filePath) {
  if (!manifest || !Array.isArray(manifest.files) || !fs.existsSync(filePath)) return false;
  const entry = manifest.files.find(file => file.relativePath === relative(installRoot, filePath));
  if (!entry || !entry.cliApplied || !entry.lastCliChecksum) return false;
  return sha256FileSync(filePath) !== entry.lastCliChecksum;
}

// File system errors in plain words: which file, and that nothing was kept.
function friendlyFileError(error) {
  if (!error || error.messageKey || !['EPERM', 'EACCES', 'EBUSY', 'EROFS'].includes(error.code)) return error;
  return initError('FILE_NOT_WRITABLE', 'init.error.fileNotWritable', error.path || '-');
}

// A failed first init leaves no Contexa state folder behind. This runs while the lock is held and
// keeps the lock file; the folder itself goes after the lock is released, and only if it is empty,
// so a contexa command that took the lock in between keeps its state.
async function clearFailedFirstInit(installRoot, lock) {
  if (await fs.pathExists(manifestPath(installRoot, MODE))) {
    const manifest = await loadManifest(installRoot, MODE).catch(() => null);
    if (!manifest || (Array.isArray(manifest.files) && manifest.files.some(file => file.cliApplied))) return false;
  }
  const root = stateRoot(installRoot, MODE);
  if (!await fs.pathExists(root)) return false;
  for (const entry of await fs.readdir(root)) {
    const entryPath = path.join(root, entry);
    if (path.resolve(entryPath) !== path.resolve(lock.filePath)) await fs.remove(entryPath);
  }
  return true;
}

async function removeFolderIfEmpty(dir) {
  try {
    await fs.rmdir(dir);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
  }
}

// The state folder ignores itself, so backups never end up in source control.
async function ensureStateIgnored(installRoot) {
  const root = stateRoot(installRoot, MODE);
  if (await fs.pathExists(root)) {
    const ignore = path.join(root, '.gitignore');
    if (!await fs.pathExists(ignore)) await fs.writeFile(ignore, '# Contexa installation record and backups\n*\n');
  }
}

// --- 6. done ---------------------------------------------------------------------------------

function printDone(context) {
  const { project, installRoot, mainClass, configPlan, apiKey, securityMode, bootDefaultUser, administrator, external,
    provider, models, database, mailUi, ollamaUrl } = context;
  const rel = file => relative(installRoot, file);
  const heading = key => console.log(chalk.white(`\n  ${t(key)}`));
  const bullet = text => console.log(chalk.gray(`    - ${text}`));
  const row = (labelKey, text) => console.log(`    ${chalk.white(t(labelKey).padEnd(12))}${text}`);
  const address = 'http://localhost:8080';
  const label = { ollama: 'Ollama', openai: 'OpenAI', anthropic: 'Anthropic' }[provider] || provider;
  const saved = key => configValue(context.saved.settingsFile, context.saved.hostFiles, key);
  // The sample accounts: of the sample application made just now, and of any application that turns them on.
  const sampleAccounts = project.createdSample
    || (saved('contexa.iam.seed.accounts.enabled') === 'true' && !saved('contexa.iam.seed.admin.password'));

  console.log(chalk.green(`\n  ${t('init.done.title')}`));

  // What the installer changed: the three files of the project, nothing hidden.
  heading('init.done.changed');
  bullet(t('init.done.changed.build', rel(project.buildFilePath)));
  if (!project.hasEnableAiSecurity) {
    bullet(t(securityMode === 'full' ? 'init.done.changed.annotationFull' : 'init.done.changed.annotationSandbox',
      rel(mainClass)));
  }
  bullet(t('init.done.changed.config', rel(configPlan.filePath)));
  if (configPlan.importTarget) bullet(t('init.done.changed.import', rel(configPlan.importTarget)));

  // What the person does now, in order, each step one line; the account with its password is part of the step.
  heading('init.done.next');
  let number = 0;
  const step = text => console.log(chalk.white(`    ${++number}. ${text}`));
  if (external) step(t('init.done.step.dbPassword', external.username, external.url));
  step(t('init.done.run'));
  // A folder below the current one reads best as a relative path, anything else as absolute.
  // Both sides as real paths, so a symbolic link in either (macOS /var) does not hide the relation.
  const real = dir => {
    try { return (require('fs').realpathSync.native || require('fs').realpathSync)(dir); } catch { return dir; }
  };
  const below = relative(real(process.cwd()), real(installRoot));
  const runDir = below.startsWith('..') ? installRoot : below;
  if (runDir !== '.') console.log(chalk.cyan(`         cd ${runDir}`));
  for (const line of runCommandText(project).split('\n')) console.log(chalk.cyan(`         ${line}`));
  if (securityMode === 'full') {
    if (sampleAccounts || administrator) {
      step(t('init.done.step.console', `${address}/contexa/admin`, address));
      if (sampleAccounts) {
        step(t('init.done.step.signInSample'));
      } else {
        step(t('init.done.step.signInAdmin', administrator.username, administrator.password, credentialsPath()));
      }
    } else {
      step(t('init.done.step.signInOwnFull'));
    }
    step(mailUi ? t('init.done.step.code', mailUi) : t('init.done.step.codeMail'));
  } else {
    if (bootDefaultUser) {
      step(t('init.done.step.signInBoot', bootDefaultUser.username, bootDefaultUser.password, credentialsPath()));
    } else if (!project.createdSample) {
      step(t('init.done.step.signInOwn'));
    }
    if (sampleAccounts || administrator) {
      step(t('init.done.step.console', `${address}/contexa/admin`, address));
      if (sampleAccounts) {
        step(t('init.done.step.signInSample'));
      } else {
        step(t('init.done.step.signInAdminHost', administrator.username, administrator.password, credentialsPath()));
      }
      step(mailUi ? t('init.done.step.code', mailUi) : t('init.done.step.codeMail'));
    }
  }

  // What was set up on this computer, with every value a person might look for. Nothing here has to be typed
  // anywhere: the settings file of the project already holds it.
  heading('init.done.ready');
  if (external) {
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
  // ENFORCE is what the engine does when no file sets a mode.
  const mode = (saved('contexa.security.zerotrust.mode') || 'ENFORCE').toUpperCase();
  row('init.done.label.mode', mode === 'SHADOW' ? t('init.done.mode')
    : t(mode === 'ENFORCE' ? 'init.done.mode.enforce' : 'init.done.mode.other', mode));
  row('init.done.label.sign', t(securityMode === 'full' ? 'init.done.signInContexa' : 'init.done.signInApp'));
  if (administrator || bootDefaultUser || (apiKey && ['entered', 'saved'].includes(apiKey.source))) {
    row('init.done.label.passwords', t('init.done.ready.passwords', credentialsPath()));
  }

  heading('init.done.links');
  row('init.done.label.site', 'https://ctxa.ai');
  row('init.done.label.docs', t('init.done.links.docsUrl'));
  row('init.done.label.demo', 'https://demo.ctxa.ai');

  console.log(chalk.gray(`\n  ${t('init.done.doctor')}`));
  console.log(chalk.gray(`  ${t('init.done.reset')}`));
}

async function offerRun(context) {
  const { project } = context;
  const { run } = await inquirer.prompt([{
    type: 'confirm', name: 'run', message: t('init.run.confirm'), default: true,
  }]);
  if (!run) return;
  console.log(chalk.gray(`\n  ${t('init.run.starting', runCommandText(project).split('\n').join(' ; '))}\n`));
  const result = await runApplication(project, {
    onStarted: ({ port }) => {
      console.log(chalk.green(`\n  v ${t('init.run.started', `http://localhost:${port}`)}`));
      console.log(chalk.gray(`    ${t('init.run.console', `http://localhost:${port}/contexa/admin`)}`));
      console.log(chalk.gray(`    ${t('init.run.stop')}\n`));
    },
  });
  if (result.outcome === 'failed') {
    console.log(chalk.red(`\n  x ${t('init.run.failed')}`));
    if (result.summary) console.log(chalk.gray(result.summary.split('\n').map(line => `    ${line}`).join('\n')));
    console.log(chalk.yellow(`  -> ${t(result.hint)}`));
    process.exitCode = 1;
  }
}

// --- main ------------------------------------------------------------------------------------

// A model this run put in place is taken out again when a later step fails; the one of `contexa model install` (opts.model) is
// taken out by that command.
async function executeInit(opts) {
  const run = { model: null, done: false };
  try {
    return await setUp(opts, run);
  } catch (error) {
    if (run.model && !run.done) await run.model.undo();
    throw error;
  }
}

async function setUp(opts, run) {
  const interactive = isInteractive(opts);
  console.log(chalk.cyan(`\n  Contexa ${releaseManifest.cliVersion} - ${t('init.title')}\n`));
  // The mode options are checked before any folder is looked at, so a contradiction changes nothing.
  const modeChoice = chooseSecurityMode({ mode: opts.mode, ownership: opts.ownership });
  if (modeChoice.alias) {
    console.log(chalk.yellow(`  ! ${t('ownership.alias', modeChoice.alias.from, modeChoice.alias.to)}`));
  }

  const contextFor = async (dir, previous, project = null) => ({
    ...resolveDedicatedContext(opts, dir, interactive, previous, Boolean((await local.loadState()).vllm)),
    // The edition `contexa model install` is about to put in place (opts.model), or the one in use on this computer.
    model: opts.model || await activeModel(),
    openAiInUse: Boolean(project) && openAiInUse(project, (await projectSettings(project)).hostFiles),
  });
  // A model that was named, or that a script takes by default, is refused before the sample application is made.
  const beforeSample = async target => {
    if (!interactive || opts.provider) await chooseProvider(opts, null, interactive, await contextFor(target, null));
  };
  const { installRoot, project } = await findApplication(opts, interactive, beforeSample);
  const { warnings } = checkProject(project);
  console.log(chalk.green(`  v ${t('init.found', project.projectName || path.basename(project.projectDir),
    project.buildTool === 'maven' ? 'Maven' : 'Gradle', project.springBootVersion || '?')}`));
  for (const warning of warnings) console.log(chalk.yellow(`  ! ${warning}`));

  const existing = await fs.pathExists(manifestPath(installRoot, MODE))
    ? await loadManifest(installRoot, MODE).catch(() => null) : null;
  if (existing && project.hasContexta) console.log(chalk.gray(`  ${t('init.again')}`));

  const mainClass = await chooseMainClass(project, installRoot, interactive);
  // SANDBOX unless --mode full (or its former name --ownership contexa) is given; the sample application made in an
  // empty folder gets FULL without an option, and an annotation already there keeps its mode.
  const securityModeChoice = resolveSecurityMode(project, modeChoice);
  const securityMode = securityModeChoice.securityMode;

  const previousProvider = existing && existing.metadata && existing.metadata.provider;
  const dedicatedContext = await contextFor(installRoot, previousProvider, project);
  let provider = await chooseProvider(opts, previousProvider, interactive, dedicatedContext);
  refuseSharedOpenAiConnection(provider, dedicatedContext);
  if (!opts.model && isDedicatedProvider(provider) && modelProblem(dedicatedContext) === MODEL_NOT_INSTALLED) {
    dedicatedContext.model = await modelToInstall(releaseSource(catalog.adapter.release, dedicatedContext.eligibility.tierSpec.form));
    run.model = dedicatedContext.model;
  }
  let resolved = await resolveLocalServices(opts, provider, interactive, previousProvider, dedicatedContext);
  if (resolved.switchProvider) {
    provider = resolved.switchProvider;
    run.model = null;
    resolved = await resolveLocalServices(opts, provider, interactive, previousProvider, dedicatedContext);
  }
  const { plan, external, slow } = resolved;
  const apiKey = await ensureApiKey(provider, project, interactive);
  const administrator = await planAdministrator(project);
  const bootDefaultUser = await planBootDefaultUser(project, securityMode);
  const baseModels = ollamaModels();
  const dedicatedTierSpec = isDedicatedProvider(provider) ? dedicatedContext.eligibility.tierSpec : null;
  const reusesExistingDatabase = Boolean(external || (existing && existing.metadata && existing.metadata.database));
  const resolvedEmbedding = (() => {
    if (process.env.CONTEXA_OLLAMA_EMBEDDING_MODEL) return baseModels.embedding;
    if (isDedicatedProvider(provider)) {
      // The database keeps the embedding model it was filled with; installs that did not record one used mxbai.
      if (reusesExistingDatabase) {
        return (existing && existing.metadata && existing.metadata.embeddingModel) || DEFAULT_OLLAMA_EMBEDDING_MODEL;
      }
      return (dedicatedTierSpec && dedicatedTierSpec.embeddingModel) || DEFAULT_DEDICATED_EMBEDDING_MODEL;
    }
    return baseModels.embedding;
  })();
  const resolvedChat = (() => {
    if (process.env.CONTEXA_OLLAMA_CHAT_MODEL) return baseModels.chat;
    if (isDedicatedProvider(provider) && dedicatedTierSpec && dedicatedTierSpec.engine === 'ollama') {
      return dedicatedTierSpec.chatModel || baseModels.chat;
    }
    return baseModels.chat;
  })();
  const models = { chat: resolvedChat, embedding: resolvedEmbedding };

  // Only the settings file Contexa wrote is its own: the application's file that got the import
  // line is recorded as changed too, but it stays the application's.
  const ownedPaths = new Set(((existing && existing.files) || [])
    .filter(file => file.cliApplied && file.kind === 'contexa-config')
    .map(file => relative(project.projectDir, path.join(installRoot, file.relativePath))));
  const configPlan = await planContexaConfig(project.projectDir, ownedPaths);

  // Which models still have to be downloaded, when Ollama can already be asked.
  let missingModels = null;
  if (plan.ollama) {
    const wanted = provider === 'ollama' ? [models.chat, models.embedding] : [models.embedding];
    if (plan.bundle) missingModels = [];
    else if (plan.ollama.action === 'create') missingModels = wanted;
    else if (plan.ollama.action !== 'start') missingModels = await local.missingModels(plan.ollama.baseUrl, wanted);
  }

  const newModel = opts.model || run.model;
  const context = {
    installRoot, project, mainClass, securityMode, securityModeChoice, configPlan, provider,
    services: plan, external, models, apiKey, missingModels, existing, administrator, bootDefaultUser,
    dedicatedTierSpec, remoteLlmUrl: isDedicatedProvider(provider) ? dedicatedContext.remoteLlmUrl : null,
    newModel, slow,
    // This computer could run the Contexa model, and only the model is not there yet.
    dedicatedNext: provider === 'ollama' && Boolean(dedicatedContext.eligibility && dedicatedContext.eligibility.eligible)
      && modelProblem(dedicatedContext) === MODEL_NOT_INSTALLED && !dedicatedContext.openAiInUse,
  };
  printPlan(context);
  if (interactive) {
    const { proceed } = await inquirer.prompt([{
      type: 'confirm', name: 'proceed', message: t('init.plan.confirm'), default: true,
    }]);
    if (!proceed) {
      console.log(chalk.yellow(`\n  ${t('init.cancelled')}\n`));
      return;
    }
  }
  console.log('');

  // Local services first: if they cannot be prepared, the project stays as it was. The model server reads its edition when
  // it starts, so a new edition is put in place before it.
  if (newModel) await newModel.place(plan.vllm);
  const prepared = await prepareLocalServices(plan, project, installRoot, provider, models, dedicatedTierSpec, dedicatedContext.model);
  const database = external || prepared.database;
  const dedicatedBaseUrl = isDedicatedProvider(provider)
    ? (dedicatedContext.remoteLlmUrl || prepared.endpoints.vllmBaseUrl || null)
    : null;
  const ollamaEmbeddingUrl = prepared.endpoints.ollamaCpuBaseUrl || null;
  context.mailUi = prepared.endpoints.mail ? prepared.endpoints.mail.uiUrl : null;
  context.database = database;
  context.ollamaUrl = prepared.endpoints.ollamaBaseUrl || null;
  context.ollamaEmbeddingUrl = ollamaEmbeddingUrl;
  context.dedicatedBaseUrl = dedicatedBaseUrl;
  if (apiKey.source === 'entered') await saveCredential(apiKey.property, apiKey.value);
  if (administrator && !administrator.saved) await saveCredential(ADMIN_PASSWORD_PROPERTY, administrator.password);
  if (bootDefaultUser && !bootDefaultUser.saved) {
    await saveCredential(APP_USER_PASSWORD_PROPERTY, `{noop}${bootDefaultUser.password}`);
  }

  context.settings = buildContexaSettings({
    database,
    provider,
    ollamaBaseUrl: prepared.endpoints.ollamaBaseUrl,
    ollamaEmbeddingBaseUrl: ollamaEmbeddingUrl,
    dedicatedBaseUrl,
    dedicatedTierSpec,
    mail: prepared.endpoints.mail,
    chatModel: models.chat,
    embeddingModel: models.embedding,
    hostOwnsDatabase: project.hostOwnsDatabase,
    hostConfigKeys: project.hostConfigKeys,
    credentialsImport: !!administrator || !!bootDefaultUser,
    bootDefaultUser: !!bootDefaultUser,
  });

  // Taken outside the try: when another contexa command holds the project, its state is not
  // touched at all.
  let lock = await acquireInstallLock(installRoot, MODE, 'init');
  try {
    await applyProjectChanges(context);
    await recordInstallMetadata(installRoot, {
      provider,
      dedicatedTier: dedicatedTierSpec ? dedicatedTierSpec.id : null,
      embeddingModel: models.embedding,
      securityMode,
      configFile: relative(installRoot, configPlan.filePath),
      database: database ? { name: database.database || null, url: database.url, external: !!external } : null,
      localServices: {
        postgres: !!plan.postgres,
        ollama: plan.ollama ? plan.ollama.mode : null,
        ollamaCpu: !!plan.ollamaCpu,
        vllm: !!plan.vllm,
      },
    }, MODE);
    await ensureStateIgnored(installRoot);
  } catch (error) {
    const cleared = await clearFailedFirstInit(installRoot, lock).catch(() => false);
    await releaseInstallLock(lock);
    lock = null;
    if (cleared) await removeFolderIfEmpty(stateRoot(installRoot, MODE));
    throw error;
  } finally {
    await releaseInstallLock(lock);
  }
  if (!external) {
    await local.registerProject(installRoot, { database: database && database.database, provider });
  }

  run.done = true;

  // What the files say now: contexa overwrites neither a setting of the application nor a settings file edited by hand.
  context.saved = await projectSettings(project);
  printDone(context);
  if (interactive && !opts.model) await offerRun(context);
  console.log('');
  return { project };
}

module.exports = {
  executeInit, findApplication, checkProject, bootSupport, javaMajorVersion, chooseProvider, resolveDedicatedContext,
  localProblemError,
};
