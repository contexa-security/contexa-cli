'use strict';

// The questions of `contexa init`, one matter each: where Contexa goes, who signs people in, where the model runs and,
// for a model of another company, whose. What is recommended follows from the project and from this computer.

const chalk = require('chalk');
const fs = require('fs-extra');
const inquirer = require('inquirer');
const path = require('path');
const { ask } = require('./ask');
const { t } = require('./i18n');
const { hasCredential } = require('./credentials');
const { providerKey } = require('./injector/config');

const answer = (value, key, ...args) => ({ value, label: t(key), note: t(`${key}.note`, ...args) });
// One more sentence below an answer, when there is one to say.
const adding = (choice, sentence) => (sentence ? { ...choice, note: `${choice.note} ${sentence}` } : choice);

// A first installation goes best into a new sample application: it shows a decision within minutes. An application of
// one's own comes next, and is recommended to somebody who set Contexa up on this computer before.
function askWhere({ target, project = null, experienced = false }) {
  const sample = answer('sample', 'init.ask.where.sample', target);
  const own = {
    value: 'own',
    label: project ? t('init.ask.where.this', project) : t('init.ask.where.own'),
    note: t(experienced ? 'init.ask.where.own.again' : 'init.ask.where.own.note'),
  };
  return ask('where', t('init.ask.where'), project && experienced ? [own, sample] : [sample, own]);
}

// The folder of an application of one's own, when contexa init was started somewhere else.
async function askFolder(isProject) {
  const clean = input => path.resolve(String(input).trim().replace(/^["']|["']$/g, ''));
  const { folder } = await inquirer.prompt([{
    type: 'input',
    name: 'folder',
    message: t('init.ask.folder'),
    validate: async input => {
      if (!String(input).trim() || !await fs.pathExists(clean(input))) return t('init.ask.folder.missing');
      return await isProject(clean(input)) || t('init.ask.folder.noProject');
    },
  }]);
  return clean(folder);
}

// An application that signs its users in keeps doing so; one without a sign-in has nobody to decide on until Contexa
// provides it.
function askMode(project) {
  const signsIn = Boolean(project.hasHostSecurityFilterChain || project.hostDefinesUsers || project.hostSecurityAlternative);
  const full = answer('full', 'init.ask.mode.full');
  const sandbox = answer('sandbox', 'init.ask.mode.sandbox');
  if (signsIn) console.log(chalk.gray(`  ${t('init.ask.mode.signsIn')}`));
  return ask('mode', t('init.ask.mode'), signsIn ? [sandbox, full] : [full, sandbox]);
}

// `kept`: the model the project runs on now ({ provider, name }), which stays unless another one is chosen. `dedicated`: this
// computer runs the Contexa model; `installs`: it is not here yet. `general`: only a general model in Ollama runs here.
// `why`: what keeps the Contexa model from running here. With one answer left nothing is asked.
async function askModel({ kept = null, dedicated, installs, general, why }) {
  const choices = [
    ...(kept ? [{ value: kept.provider, label: t('init.ask.model.kept'), note: kept.name }] : []),
    ...(dedicated ? [adding(answer('dedicated', 'init.ask.model.here'), installs && t('init.ask.model.here.installs'))] : []),
    answer('hosted', 'init.ask.model.hosted'),
    ...(general ? [answer('ollama', 'init.ask.model.general')] : []),
  ];
  if (why) console.log(chalk.yellow(`  ! ${why}`));
  return choices.length === 1 ? choices[0].value : ask('model', t('init.ask.model'), choices);
}

// Where the key of a company is already, or null: in the application's settings, in the environment, or kept by contexa.
async function existingKey(provider, project) {
  const key = providerKey(provider);
  if (project && project.hostConfigKeys.has(key.property)) return { source: 'application' };
  if (process.env[key.env]) return { source: 'environment', env: key.env };
  if (await hasCredential(key.property)) return { source: 'saved' };
  return null;
}

// A company whose key is there already comes first. Otherwise OpenAI, which also does the embeddings, so that no model is
// downloaded.
async function askCompany(project) {
  const companies = [];
  for (const company of ['openai', 'anthropic']) {
    const keyed = Boolean(await existingKey(company, project));
    const choice = { ...adding(answer(company, `init.ask.company.${company}`), keyed && t('init.ask.company.keyed')), keyed };
    if (keyed && !companies.some(other => other.keyed)) companies.unshift(choice);
    else companies.push(choice);
  }
  return ask('provider', t('init.ask.company'), companies);
}

// After the summary: true, 'details' (every file and service first) or false.
function askStart({ details = true } = {}) {
  return ask('proceed', t('init.ask.start'), [
    answer(true, 'init.ask.start.yes'),
    ...(details ? [answer('details', 'init.ask.start.details')] : []),
    answer(false, 'init.ask.start.no'),
  ]);
}

module.exports = { askWhere, askFolder, askMode, askModel, askCompany, askStart, existingKey };
