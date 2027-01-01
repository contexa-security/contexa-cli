'use strict';

// `contexa poc`: a trial of Contexa on the customer's own computer, and the file they can hand over afterwards.
//
//   start    look whether the project is ready, say what would be handed over, and begin
//   status   how far the trial is and the one thing to do next
//   check    try a request that should be stopped, with a test account, and note what the decision was
//   report   write the file, and a page for the customer
//
// It reads the records of the engine, and sends nothing: the customer opens the file and mails it, or does not.

const chalk = require('chalk');
const fs = require('fs-extra');
const inquirer = require('inquirer');
const ora = require('ora');
const path = require('path');
const { ask } = require('../core/ask');
const { detectSpringProject } = require('../core/detector');
const { getLocale, setCommand, t } = require('../core/i18n');
const { DECISIONS, address } = require('../core/init-guide');
const local = require('../core/local-infra');
const { INSTALL_MODES, loadManifest } = require('../core/manifest');
const { configValue, projectSettings } = require('../core/project-settings');
const records = require('../core/poc/records');
const { isOurs, ofOneVersion, page, render, reportOf, wrongOnes } = require('../core/poc/report');
const { PROMPTS } = require('../core/poc/situation');
const { SHARE_KEY, loadTrial, saveTrial, shareFor, shareSet, trialFolder, writeShare } = require('../core/poc/state');
const { EXERCISES, LEAST, STOPPED, faults, ownWordsIn } = require('../core/poc/tally');
const { findInstallRoot } = require('./doctor');

const MAIL = 'support@ctxa.ai';
const MODE_KEY = 'contexa.security.zerotrust.mode';
const SAMPLE_KEY = 'contexa.iam.seed.accounts.enabled';
// Below this, little is left once circumstances fewer than three people share are taken out.
const FEW_PEOPLE = 10;
const NEEDED = { days: 14, reviewed: 35, exercises: 12, kinds: 3, waitMs: 60000 };
// Test hook: CONTEXA_TEST_POC holds smaller numbers, so that a trial of two weeks can be tried in an hour.
const needed = () => ({ ...NEEDED, ...JSON.parse(process.env.CONTEXA_TEST_POC || '{}') });

const say = (text = '') => console.log(text ? `  ${text}` : '');
const title = key => console.log(chalk.cyan(`\n  ${t(key)}\n`));
const warn = text => console.log(chalk.yellow(`  ! ${text}`));
const answerName = answer => t(`poc.answer.${answer}`);
const namesIn = text => [...new Set(String(text || '').split(',').map(name => name.trim()).filter(Boolean))];

async function confirmed(message, byDefault = true) {
  const { yes } = await inquirer.prompt([{ type: 'confirm', name: 'yes', message, default: byDefault }]);
  return yes;
}

const enter = message => inquirer.prompt([{ type: 'input', name: 'enter', message }]);

async function readProject(opts) {
  const dir = path.resolve(opts.dir || process.cwd());
  const installRoot = await findInstallRoot(dir);
  const project = await detectSpringProject(dir, { probeDocker: false });
  if (!project.isSpring || (!installRoot && !project.hasContexta)) throw records.recordsError('POC_NOT_INSTALLED', 'poc.error.notInstalled', dir);
  const settings = await projectSettings(project);
  const root = installRoot || project.projectDir;
  const manifest = installRoot ? await loadManifest(installRoot, INSTALL_MODES.NORMAL).catch(() => null) : null;
  const version = String(project.contextaVersion || (manifest && manifest.metadata && manifest.metadata.starterVersion) || '').match(/^\d+\.\d+\.\d+/);
  return { root, installRoot, project, settings, engine: version ? version[0] : null, db: records.connection(settings, await local.loadState()) };
}

async function underWay(root) {
  const trial = await loadTrial(root);
  if (!trial) throw records.recordsError('POC_NOT_STARTED', 'poc.error.notStarted');
  return trial;
}

// The mode an administrator saved counts before the files; ENFORCE is what the engine does when nobody sets one.
const modeOf = (saved, settings) => (saved || configValue(settings.settingsFile, settings.hostFiles, MODE_KEY) || 'ENFORCE').toUpperCase();

function refuseOtherMode(mode, project) {
  if (mode !== 'SHADOW') throw records.recordsError('POC_MODE', 'poc.error.mode', mode, `${address({ saved: project.settings })}/contexa/admin/system-settings`, MODE_KEY);
}

// --- start --------------------------------------------------------------------------------------

async function runStart(opts) {
  setCommand('contexa poc start');
  title('poc.start.title');
  const project = await readProject(opts);
  // The sample of contexa init signs people in with accounts made up for it: its records say nothing about real work.
  if (configValue(project.settings.settingsFile, project.settings.hostFiles, SAMPLE_KEY) === 'true') throw records.recordsError('POC_SAMPLE', 'poc.error.sample', SAMPLE_KEY);
  const before = opts.again ? null : await loadTrial(project.root);
  const found = records.overview(project.db);
  refuseOtherMode(modeOf(found.mode, project.settings), project);
  const unknown = found.prompts.filter(prompt => !PROMPTS.includes(prompt));
  if (found.prompts.length && unknown.length === found.prompts.length) throw records.recordsError('POC_PROMPT', 'poc.error.prompt', unknown.join(', '));

  if (before) {
    say(t('poc.start.underWay', before.accounts.join(', ')));
    await keepShare(project, before.share);
    say();
    return;
  }
  say(chalk.green(t('poc.start.ready', found.lastDay, found.people)));
  if (found.people < FEW_PEOPLE) warn(t('poc.start.fewPeople', found.people, LEAST));
  if (found.companyRecords === false) warn(t('poc.start.noRecords'));
  say();
  for (const part of ['leaves', 'stays']) {
    say(chalk.white(t(`poc.start.${part}`)));
    for (const line of t(`poc.start.${part}.list`).split('\n')) say(`  - ${line}`);
    say();
  }
  say(t('poc.start.never', MAIL));
  say();
  if (!opts.yes && !await confirmed(t('poc.start.agree'))) return void say(t('poc.start.notAgreed'));

  const accounts = namesIn(opts.testAccount || (opts.yes ? '' : await askAccounts()));
  if (!accounts.length) throw records.recordsError('POC_ACCOUNT', 'poc.error.account');
  const known = records.knownAccounts(project.db, accounts);
  for (const account of accounts.filter(name => !known.includes(name))) warn(t('poc.start.accountNew', account));

  const share = shareSet(project.settings) || shareFor(found.lastDay);
  const changed = await keepShare(project, share);
  if (changed && !opts.yes) await enter(t('poc.start.restarted'));
  await saveTrial(project.root, { version: 1, agreedAt: new Date().toISOString(), started: records.newest(project.db), share, accounts, exercises: [] });
  const need = needed();
  say();
  say(chalk.green(t('poc.start.done', need.days)));
  say(t('poc.start.use', accounts.join(', ')));
  say(t('poc.start.next'));
  say();
}

async function askAccounts() {
  say(t('poc.start.account.why'));
  const { account } = await inquirer.prompt([{
    type: 'input', name: 'account', message: t('poc.start.account'), validate: text => (namesIn(text).length ? true : t('poc.error.account')),
  }]);
  return account;
}

// Makes the engine keep the share of ordinary decisions a report needs. True when the application has to be started again.
async function keepShare({ installRoot, settings }, share) {
  if (shareSet(settings) !== null) return false;
  if (await writeShare(installRoot, settings, share)) say(t('poc.start.shareAdded', share, path.relative(process.cwd(), settings.settingsFile)));
  else say(t('poc.start.shareByHand', `${SHARE_KEY}: ${share}`));
  say(chalk.yellow(t('poc.start.restart')));
  return true;
}

// --- status -------------------------------------------------------------------------------------

// How far everything a report needs is, in the order it is shown.
function stepsOf(trial, found) {
  const need = needed();
  const kinds = new Set(trial.exercises.map(item => item.kind)).size;
  return [
    { id: 'days', have: found.days, need: need.days },
    { id: 'reviewed', have: found.reviewed, need: need.reviewed },
    { id: 'exercises', have: trial.exercises.length, need: need.exercises },
    { id: 'kinds', have: kinds, need: need.kinds },
  ];
}

const reviewPage = project => `${address({ saved: project.settings })}${DECISIONS}?view=review`;

function nextStep(steps, found, project) {
  const open = new Set(steps.filter(step => step.have < step.need).map(step => step.id));
  if (open.has('reviewed') && found.waiting > 0) return t('poc.next.review', steps[1].need - steps[1].have, reviewPage(project));
  if (open.has('exercises') || open.has('kinds')) return t('poc.next.check');
  if (open.has('days')) return t('poc.next.wait', steps[0].need - steps[0].have);
  if (open.has('reviewed')) return t('poc.next.noneToReview', reviewPage(project));
  return t('poc.next.report');
}

function printSteps(steps) {
  for (const { id, have, need } of steps) {
    const mark = have >= need ? chalk.green('v') : chalk.gray('-');
    say(`${mark} ${t(`poc.step.${id}`, have, need)}`);
  }
}

async function runStatus(opts) {
  setCommand('contexa poc status');
  title('poc.status.title');
  const project = await readProject(opts);
  const trial = await underWay(project.root);
  const found = records.progress(project.db, trial.started, trial.accounts);
  const steps = stepsOf(trial, found);
  printSteps(steps);
  say();
  const mode = modeOf(records.overview(project.db).mode, project.settings);
  if (mode !== 'SHADOW') warn(t('poc.status.mode', mode));
  if (shareSet(project.settings) === null) warn(t('poc.status.shareGone'));
  if (found.decisions === 0) warn(t('poc.status.noDecisions'));
  say(chalk.white(nextStep(steps, found, project)));
  say();
}

// --- check --------------------------------------------------------------------------------------

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The decisions on the test account that were not there before. A request is decided on while it is answered or a little later, so this
// waits until something is there and nothing more has come for three seconds.
async function newDecisions(db, account, known) {
  const spinner = ora({ text: t('poc.check.reading'), discardStdin: false }).start();
  const until = Date.now() + needed().waitMs;
  let found = [];
  try {
    for (;;) {
      const now = records.decisionsOf(db, [account]).filter(decision => !known.has(decision.id));
      if ((now.length > 0 && now.length === found.length) || Date.now() > until) return now;
      found = now;
      await sleep(Math.min(3000, needed().waitMs));
    }
  } finally {
    spinner.stop();
  }
}

// The test account for the next check. After a decision that stops, the engine does not decide on that account again for a while, so the
// next one is an account that is not resting, the one used longest ago first. `stopped`: what this one rests from, when all of them do.
function nextAccount(accounts, decisions) {
  const turn = account => decisions.findIndex(decision => decision.account === account && !decision.agent);
  const stop = account => decisions.find((decision, index) => index === turn(account) && STOPPED.includes(decision.answer) && !decision.lifted) || null;
  const waited = account => (turn(account) < 0 ? decisions.length : turn(account));
  const [account] = [...accounts].sort((left, right) => Number(Boolean(stop(left))) - Number(Boolean(stop(right))) || waited(right) - waited(left));
  return { account, stopped: stop(account) };
}

async function runCheck(opts) {
  setCommand('contexa poc check');
  title('poc.check.title');
  const project = await readProject(opts);
  const trial = await underWay(project.root);
  say(t('poc.check.only', trial.accounts.join(', ')));
  say();
  const need = needed();
  for (;;) {
    const times = kind => trial.exercises.filter(item => item.kind === kind).length;
    const offered = Object.entries(EXERCISES).sort(([, left], [, right]) => times(left) - times(right));
    const id = await ask('kind', t('poc.check.which'), [
      ...offered.map(([name, kind]) => ({ value: name, label: times(kind) ? t('poc.check.times', t(`poc.kind.${name}`), times(kind)) : t(`poc.kind.${name}`), note: t(`poc.kind.${name}.how`) })),
      { value: null, label: t('poc.check.stop') },
    ]);
    if (!id) break;
    const before = records.decisionsOf(project.db, trial.accounts);
    const { account, stopped } = nextAccount(trial.accounts, before);
    say();
    if (stopped) warn(t('poc.check.resting', account, answerName(stopped.answer), `${address({ saved: project.settings })}${DECISIONS}/${stopped.id}`));
    say(chalk.white(t(`poc.kind.${id}.do`, account)));
    await enter(t('poc.check.enter'));
    const found = await newDecisions(project.db, account, new Set(before.map(decision => decision.id)));
    if (!found.length) {
      warn(t('poc.check.nothing', account));
      say();
      continue;
    }
    const picked = await ask('decision', t('poc.check.pick'), [
      ...found.map(decision => ({
        value: decision, label: `${[decision.method, decision.path].filter(Boolean).join(' ')} -> ${answerName(decision.answer)}${decision.agent ? ` (${t('poc.check.agent')})` : ''}`,
      })),
      { value: null, label: t('poc.check.noneOfThese') },
    ], { recommended: false });
    if (picked) {
      trial.exercises.push({ kind: EXERCISES[id], id: picked.id, answer: picked.answer, model: picked.model });
      await saveTrial(project.root, trial);
      say(chalk.green(t('poc.check.noted', answerName(picked.answer), trial.exercises.length, need.exercises)));
    }
    say();
  }
  say();
  printSteps(stepsOf(trial, records.progress(project.db, trial.started, trial.accounts)).slice(2));
  say();
}

// --- report -------------------------------------------------------------------------------------

// Values that say that there is nothing, or that nobody knows. They are counted on the screen; the file has them in full.
const NOTHING = /=(?:no|none|other|first|not an agent|not stated|none stated|not looked up|not recorded|not known|no stop|no group)$/;

// Shows each wrong decision as the file would tell it, those that read the same as one, and returns the ones the customer keeps.
async function chooseWrong(lines) {
  const same = new Map();
  for (const line of lines) {
    const key = JSON.stringify(line);
    same.set(key, [...(same.get(key) || []), line]);
  }
  const chosen = [];
  let number = 0;
  for (const group of same.values()) {
    const [line] = group;
    const told = line.situation.filter(fact => !NOTHING.test(fact));
    number++;
    say(chalk.white(t('poc.report.line', number, same.size) + (group.length > 1 ? ` ${t('poc.report.line.same', group.length)}` : '')));
    say(`  ${t('poc.report.line.answer', line.ours ? answerName(line.answer) : t('poc.report.line.notSaid'), t(`poc.report.should.${line.should.replace(/ /g, '')}`))}`);
    for (const fact of told) say(chalk.gray(`    ${fact}`));
    if (told.length < line.situation.length) say(chalk.gray(`    ${t('poc.report.line.nothing', line.situation.length - told.length)}`));
    if (await confirmed(t('poc.report.line.include'))) chosen.push(...group);
    say();
  }
  return chosen;
}

async function runReport(opts) {
  setCommand('contexa poc report');
  title('poc.report.title');
  const project = await readProject(opts);
  const trial = await underWay(project.root);
  const found = records.progress(project.db, trial.started, trial.accounts);
  const steps = stepsOf(trial, found);
  if (steps.some(step => step.have < step.need)) {
    printSteps(steps);
    say();
    say(chalk.white(nextStep(steps, found, project)));
    say();
    process.exitCode = 1;
    return;
  }

  const spinner = ora({ text: t('poc.report.reading', 0), discardStdin: false }).start();
  let sealed;
  try {
    sealed = records.sealedSince(project.db, trial.started, trial.accounts, count => { spinner.text = t('poc.report.reading', count); });
  } finally {
    spinner.stop();
  }
  const { prompt, kept } = ofOneVersion(sealed.decisions);
  if (!kept.length) {
    throw records.recordsError('POC_PROMPT', 'poc.error.prompt', [...new Set(sealed.decisions.map(decision => decision.prompt || '-'))].join(', ') || '-');
  }
  const reviews = records.reviewsSince(project.db, trial.started, trial.accounts);
  const { lines, left } = wrongOnes(reviews, kept);
  if (lines.length) {
    say(t('poc.report.wrong', lines.length, LEAST));
    say();
  }
  if (left) say(chalk.gray(t('poc.report.tooRare', left, LEAST)));
  const wrong = await chooseWrong(lines);
  const report = reportOf({
    engine: project.engine, prompt, days: found.days, total: found.decisions, share: trial.share, decisions: kept, reviews, exercises: trial.exercises, wrong,
  });
  if (!report) throw records.recordsError('POC_FEW_PEOPLE', 'poc.error.fewPeople', LEAST);
  // Nothing is written when there is anything in the report that should not be there.
  const wrongPlaces = [...faults(report), ...ownWordsIn(report, sealed.words)];
  if (wrongPlaces.length) throw records.recordsError('POC_REPORT_UNSAFE', 'poc.error.unsafe', wrongPlaces.length, MAIL);

  const folder = trialFolder(project.root);
  const reportFile = path.join(folder, 'contexa-poc-report.json');
  const pageFile = path.join(folder, 'contexa-poc-result.html');
  await fs.writeFile(reportFile, render(report));
  await fs.writeFile(pageFile, page({
    lang: getLocale(), project: project.project.projectName, days: found.days, answers: records.answersSince(project.db, trial.started, trial.accounts),
    reviews, exercises: trial.exercises,
  }));
  say(chalk.green(t('poc.report.done')));
  say(`  ${t('poc.report.file')}  ${reportFile}`);
  say(`  ${t('poc.report.page')}  ${pageFile}`);
  say();
  say(t('poc.report.look'));
  say(t('poc.report.mail', MAIL));
  if (!kept.every(decision => isOurs(decision.model))) say(t('poc.report.otherModel'));
  say();
}

module.exports = function registerPocCommand(program) {
  const poc = program.command('poc').description(t('poc.description'));
  const add = (name, run) => poc.command(name).description(t(`poc.${name}.description`)).option('--dir <path>', t('init.option.dir')).action(run);
  add('start', runStart)
    .option('--test-account <name>', t('poc.option.testAccount'))
    .option('--again', t('poc.option.again'))
    .option('--yes', t('poc.option.yes'));
  add('status', runStatus);
  add('check', runCheck);
  add('report', runReport);
};
Object.assign(module.exports, { runStart, runStatus, runCheck, runReport });
