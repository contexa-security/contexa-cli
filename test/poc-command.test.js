'use strict';

// `contexa poc` in a project that contexa init set up. What the database holds is given by each test; everything else is real.

process.env.CONTEXA_LANG = 'en';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const inquirer = require('inquirer');

const { runCheck, runReport, runStart, runStatus } = require('../src/commands/poc');
const { configValue } = require('../src/core/project-settings');
const store = require('../src/core/model-store');
const { faults } = require('../src/core/poc/tally');
const records = require('../src/core/poc/records');
const { SHARE_KEY, loadTrial, saveTrial, shareFor, trialFolder } = require('../src/core/poc/state');
const { cliEnv, createGradleProject, createSandbox, runCliSync, snapshotDirectory } = require('./harness');
const { PROMPT, decisionsOf } = require('./poc-fixtures');

const SETTINGS = path.join('src', 'main', 'resources', 'config', 'application.yml');
const PEOPLE = ['a.jones', 'b.smith', 'c.walker', 'd.wilson'];
const READY = { mode: null, lastDay: 1000, people: 40, prompts: [PROMPT], companyRecords: true };

// A project after contexa init, with the database of `records` replaced by what a test gives.
async function projectFor(t, database = {}) {
  const sandbox = await createSandbox('ctxa-poc-');
  const saved = { env: { ...process.env }, records: { ...records }, exitCode: process.exitCode };
  Object.assign(process.env, cliEnv(sandbox), { CONTEXA_TEST_POC: JSON.stringify({ waitMs: 20 }) });
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in saved.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
    Object.assign(records, saved.records);
    process.exitCode = saved.exitCode;
    await fs.remove(sandbox.root);
  });
  const dir = await createGradleProject(path.join(sandbox.root, 'work'), 'shop');
  const before = await snapshotDirectory(dir);
  const init = runCliSync(['init', '--yes', '--dir', dir], { env: cliEnv(sandbox) });
  assert.equal(init.code, 0, init.output);
  Object.assign(records, {
    overview: () => READY, newest: () => '2026-12-31 10:00:00', knownAccounts: (db, accounts) => accounts,
    progress: () => ({ days: 0, decisions: 0, reviewed: 0, waiting: 0 }), ...database,
  });
  return { sandbox, dir, before, settings: path.join(dir, SETTINGS) };
}

// Runs a command with the answers given by question name (a list: one after the other); returns what it printed and asked.
async function running(command, opts, answers = {}) {
  const lines = [];
  const asked = [];
  const saved = { prompt: inquirer.prompt, log: console.log };
  inquirer.prompt = async ([question]) => {
    asked.push(question);
    assert.ok(question.name in answers, `unexpected question: ${question.name}`);
    const given = answers[question.name];
    const answer = Array.isArray(given) ? given.shift() : given;
    return { [question.name]: typeof answer === 'function' ? answer(question) : answer };
  };
  console.log = (text = '') => lines.push(text);
  try {
    await command(opts);
  } finally {
    inquirer.prompt = saved.prompt;
    console.log = saved.log;
  }
  return { output: lines.join('\n'), asked };
}

test('a trial is not begun where Contexa stops people, and nothing is changed', async t => {
  const { dir } = await projectFor(t, { overview: () => ({ ...READY, mode: 'ENFORCE' }) });
  const before = await snapshotDirectory(dir);
  await assert.rejects(running(runStart, { dir, yes: true, testAccount: 'trial' }), error => error.code === 'POC_MODE' && error.messageArgs[0] === 'ENFORCE');
  assert.deepEqual(await snapshotDirectory(dir), before);
  assert.equal(await loadTrial(dir), null);
});

test('the sample application is no trial', async t => {
  const { dir } = await projectFor(t);
  await fs.appendFile(path.join(dir, 'src', 'main', 'resources', 'application.yml'), '\n---\ncontexa:\n  iam:\n    seed:\n      accounts:\n        enabled: true\n');
  await assert.rejects(running(runStart, { dir, yes: true, testAccount: 'trial' }), { code: 'POC_SAMPLE' });
});

test('a version of Contexa whose records cannot be read is told before the trial', async t => {
  const { dir } = await projectFor(t, { overview: () => ({ ...READY, prompts: ['2031.01.01-v9.0'] }) });
  await assert.rejects(running(runStart, { dir, yes: true, testAccount: 'trial' }), { code: 'POC_PROMPT' });
});

test('somebody who does not agree changes nothing', async t => {
  const { dir } = await projectFor(t);
  const before = await snapshotDirectory(dir);
  const { output } = await running(runStart, { dir }, { yes: false });
  assert.match(output, /What never goes into it/);
  assert.match(output, /support@ctxa\.ai/);
  assert.deepEqual(await snapshotDirectory(dir), before);
  assert.equal(await loadTrial(dir), null);
});

test('start adds one setting, keeps the trial outside the project, and contexa reset puts everything back', async t => {
  const { sandbox, dir, before, settings } = await projectFor(t, { overview: () => ({ ...READY, people: 4, companyRecords: false }) });
  records.knownAccounts = () => ['trial'];
  const { output } = await running(runStart, { dir }, { yes: true, account: ' trial, trial2,trial ', enter: '' });
  assert.match(output, /trial2 has not sent a request/);
  assert.match(output, /Only 4 people/);
  assert.match(output, /does not know your approvals/);
  assert.equal(configValue(settings, [], SHARE_KEY), '20', '200 of 1000 decisions a day');
  const trial = await loadTrial(dir);
  assert.deepEqual([trial.started, trial.share, trial.accounts, trial.exercises, trial.round], ['2026-12-31 10:00:00', 20, ['trial', 'trial2'], [], 1]);
  assert.ok(!trialFolder(dir).startsWith(dir));

  const again = await running(runStart, { dir });
  assert.match(again.output, /already under way; the test accounts are trial, trial2\./);
  assert.deepEqual(await loadTrial(dir), trial);

  const reset = runCliSync(['reset', '--yes', '--dir', dir], { env: cliEnv(sandbox) });
  assert.equal(reset.code, 0, reset.output);
  assert.deepEqual(await snapshotDirectory(dir), before);
});

test('a settings file somebody edited is not touched: the line to add is shown', async t => {
  const { dir, settings } = await projectFor(t);
  await fs.appendFile(settings, '# my own note\n');
  const text = await fs.readFile(settings, 'utf8');
  const { output } = await running(runStart, { dir, yes: true, testAccount: 'trial' });
  assert.match(output, /contexa\.pqa\.oss\.sealed-evidence\.sample-percent: 20/);
  assert.equal(await fs.readFile(settings, 'utf8'), text);
  assert.ok(await loadTrial(dir));
});

test('the share keeps about 200 decisions a day', () => {
  assert.deepEqual([0, 50, 200, 1000, 20000, 1000000].map(shareFor), [20, 100, 100, 20, 1, 1]);
});

test('status says the one thing to do next', async t => {
  const { dir } = await projectFor(t);
  await assert.rejects(running(runStatus, { dir }), { code: 'POC_NOT_STARTED' });
  await running(runStart, { dir, yes: true, testAccount: 'trial' });
  const at = async (found, exercises = []) => {
    records.progress = () => ({ decisions: 500, ...found });
    await saveTrial(dir, { ...await loadTrial(dir), exercises });
    return (await running(runStatus, { dir })).output;
  };
  const done = ['not their work', 'without approval', 'account on another device'].flatMap(kind => Array.from({ length: 4 }, () => ({ kind, answer: 'BLOCK', model: 'contexa-l1' })));
  assert.match(await at({ days: 3, reviewed: 10, waiting: 8 }), /say for 25 more decisions .*http:\/\/localhost:\d+\/contexa\/admin\/zero-trust\/decisions\?view=review/);
  assert.match(await at({ days: 3, reviewed: 10, waiting: 0 }), /Next: contexa poc check/);
  assert.match(await at({ days: 3, reviewed: 35, waiting: 9 }, done), /11 more days/);
  assert.match(await at({ days: 14, reviewed: 20, waiting: 0 }, done), /nothing waits for you today/);
  assert.match(await at({ days: 14, reviewed: 35, waiting: 9 }, done), /Next: contexa poc report/);
  records.overview = () => ({ ...READY, mode: 'ENFORCE' });
  assert.match((await running(runStatus, { dir })).output, /ENFORCE mode now and may stop your users/);
});

test('a check notes the decision the customer picks, and nothing when there is none', async t => {
  const { dir } = await projectFor(t);
  await running(runStart, { dir, yes: true, testAccount: 'trial' });
  const old = { id: 'old', account: 'trial', answer: 'ALLOW', model: 'contexa-l1', method: 'GET', path: '/home', agent: false };
  let now = [old];
  records.decisionsOf = (db, accounts) => { assert.deepEqual(accounts, ['trial']); return now; };
  const nothing = await running(runCheck, { dir }, { kind: ['work', null], enter: '' });
  assert.match(nothing.output, /No new decision for trial/);
  assert.deepEqual((await loadTrial(dir)).exercises, []);

  const mine = { id: 'new', account: 'trial', answer: 'CHALLENGE', model: 'contexa-l1', method: 'GET', path: '/drawings/9', agent: false };
  const { asked, output } = await running(runCheck, { dir }, {
    kind: ['work', null], enter: () => { now = [mine, old]; return ''; }, decision: question => question.choices[0].value,
  });
  assert.deepEqual(asked.find(question => question.name === 'decision').choices.map(choice => choice.short), ['GET /drawings/9 -> Step-up authentication', 'None of these']);
  assert.match(output, /Noted: Step-up authentication\. 1 of 12 checks done/);
  assert.deepEqual((await loadTrial(dir)).exercises, [{ kind: 'not their work', id: 'new', answer: 'CHALLENGE', model: 'contexa-l1' }]);
  const next = await running(runCheck, { dir }, { kind: null });
  assert.notEqual(next.asked[0].choices[0].value, 'work', 'the kind tried least comes first');
});

test('an account Contexa stopped rests: the next one is taken, and when all rest the customer is told why', async t => {
  const { dir } = await projectFor(t);
  await running(runStart, { dir, yes: true, testAccount: 'one,two' });
  const decision = (id, account, answer, lifted = false) => ({ id, account, answer, lifted, agent: false, method: 'GET', path: '/x', model: 'contexa-l1' });
  const askedFor = async decisions => {
    records.decisionsOf = (db, accounts) => decisions.filter(item => accounts.includes(item.account));
    return (await running(runCheck, { dir }, { kind: ['work', null], enter: '' })).output;
  };
  assert.match(await askedFor([decision('1', 'one', 'CHALLENGE')]), /As two, open something/);
  assert.match(await askedFor([decision('2', 'two', 'ALLOW'), decision('1', 'one', 'ALLOW')]), /As one, open something/, 'the one used longest ago');
  assert.match(await askedFor([decision('2', 'two', 'CHALLENGE'), decision('1', 'one', 'BLOCK', true)]), /As one, open something/, 'an administrator ended the block');
  const all = await askedFor([decision('2', 'two', 'CHALLENGE'), decision('1', 'one', 'BLOCK')]);
  assert.match(all, /The last decision on one was: Block\..*"Observe again" on that decision: http:\/\/localhost:\d+\/contexa\/admin\/zero-trust\/decisions\/1/);
  assert.match(all, /As one, open something/);
});

const finishedExercises = () => ['not their work', 'without approval', 'account on another device']
  .flatMap(kind => Array.from({ length: 4 }, () => ({ kind, answer: 'BLOCK', model: 'contexa-l1' })));

// A trial that has everything, with the decisions of four people.
async function finished(t, more = {}) {
  const decisions = [
    ...decisionsOf(PEOPLE), ...decisionsOf(PEOPLE, { zone: 'EXTERNAL', assigned: false }, { answer: 'CHALLENGE' }), ...Array.from({ length: 5 }, () => decisionsOf(PEOPLE)).flat(),
  ];
  const project = await projectFor(t, {
    progress: () => ({ days: 14, decisions: 900, reviewed: 35, waiting: 0, shadow: 900, enforce: 0 }),
    sealedDuring: (db, period, account, onPage) => { onPage(decisions.length); return { decisions, words: new Set(PEOPLE) }; },
    reviewsDuring: () => [...[4, 5].map(index => ({ id: decisions[index].id, right: false, reason: 'OVERREACTION', answer: 'CHALLENGE' })), { id: decisions[0].id, right: true, reason: null, answer: 'ALLOW' }],
    answersDuring: () => ({ ALLOW: 870, CHALLENGE: 30 }), ...more,
  });
  await running(runStart, { dir: project.dir, yes: true, testAccount: 'trial' });
  await saveTrial(project.dir, { ...await loadTrial(project.dir), share: 100, exercises: finishedExercises() });
  const files = ['contexa-poc-report.json', 'contexa-poc-result.html'].map(name => path.join(trialFolder(project.dir), name));
  return { ...project, decisions, files };
}

test('report writes the file and the page, and says that nothing was sent', async t => {
  const { dir, files } = await finished(t);
  const { asked, output } = await running(runReport, { dir }, { yes: true });
  assert.match(output, /Nothing was sent/);
  assert.match(output, /Situation 1 of 1 \(2 decisions read the same\)/);
  assert.match(output, /zone=outside/);
  assert.match(output, /and \d+ more that say "none"/);
  assert.equal(asked.length, 1, 'what reads the same is asked once');
  assert.ok(files.every(file => output.includes(file)));
  const report = await fs.readJson(files[0]);
  assert.deepEqual(faults(report), []);
  assert.deepEqual([report.days, report.decisions, report.model, report.wrong.length], [14, 900, 'contexa', 2]);
  assert.deepEqual([report.format, report.edition, report.mode, report.round], ['contexa-poc-report/2', 'not known', 'shadow', 1]);
  assert.match(output, /mail it to support@ctxa\.ai[\s\S]*My Hugging Face name:[\s\S]*Who I am[\s\S]*What is kept of your mail[^\n]*https:\/\/ctxa\.ai\/trust#participants/);
  assert.match(await fs.readFile(files[1], 'utf8'), /shop, 14 days, 900 decisions/);
  for (const person of PEOPLE) assert.ok(!(await fs.readFile(files[0], 'utf8')).includes(person));
});

test('when every decision of the period was kept, all of them count, and the file made again counts the same way', async t => {
  let decided = 900;
  const { dir, files, decisions } = await finished(t, { progress: () => ({ days: 14, decisions: decided, reviewed: 35, waiting: 0, shadow: decided, enforce: 0 }) });
  const begun = { ...await loadTrial(dir), share: 99 };
  const made = async () => { await running(runReport, { dir }, { yes: true }); return fs.readJson(files[0]); };
  await saveTrial(dir, begun);
  assert.equal((await made()).share, 99, 'most of them were not kept: the even sample');
  await fs.remove(files[0]);
  await saveTrial(dir, begun);
  decided = decisions.length;
  const whole = await made();
  assert.deepEqual([whole.share, whole.table.decisions], [100, decisions.length]);
  decided = 900;
  assert.deepEqual(await made(), { ...whole, decisions: 900 }, 'what the engine has thrown away since then changes nothing about the sample');
});

test('a wrong decision the customer leaves out is not in the file', async t => {
  const { dir, files } = await finished(t);
  await running(runReport, { dir }, { yes: false });
  assert.deepEqual((await fs.readJson(files[0])).wrong, []);
});

test('no file while something is missing, with fewer than three people, or when the last look finds something', async t => {
  const { dir, files, decisions } = await finished(t, { progress: () => ({ days: 9, decisions: 500, reviewed: 35, waiting: 0 }) });
  const early = await running(runReport, { dir });
  assert.match(early.output, /Days +9 of 14/);
  assert.equal(process.exitCode, 1);

  records.progress = () => ({ days: 14, decisions: 900, reviewed: 35, waiting: 0 });
  records.reviewsDuring = () => [];
  const given = (list, words = new Set()) => { records.sealedDuring = () => ({ decisions: list, words }); };
  given(decisions.filter(item => /a\.jones|b\.smith/.test(item.who)));
  await assert.rejects(running(runReport, { dir }), { code: 'POC_FEW_PEOPLE' });
  given(decisions.map(item => ({ ...item, prompt: '2031.01.01-v9.0' })));
  await assert.rejects(running(runReport, { dir }), { code: 'POC_PROMPT' });
  given(decisions.map(item => ({ ...item, situation: { ...item.situation, zone: 'Seoul office' } })));
  await assert.rejects(running(runReport, { dir }), { code: 'POC_REPORT_UNSAFE' });
  for (const file of files) assert.ok(!await fs.pathExists(file));
});

test('the first file ends the period: made again it is about the same days, and the next period begins where it ended', async t => {
  const { dir, files } = await finished(t);
  const periods = [];
  const note = name => { const given = records[name]; records[name] = (db, period, ...rest) => { periods.push(period); return given(db, period, ...rest); }; };
  ['progress', 'sealedDuring', 'reviewsDuring', 'answersDuring'].forEach(note);
  records.newest = () => '2027-01-15 09:00:00';
  await running(runReport, { dir }, { yes: true });
  const first = { from: '2026-12-31 10:00:00', until: '2027-01-15 09:00:00' };
  assert.ok(periods.length === 4 && periods.every(period => period.from === first.from && period.until === first.until), JSON.stringify(periods));
  const text = await fs.readFile(files[0], 'utf8');

  // Three months go by, and the same command is about the same days.
  records.newest = () => '2027-04-15 09:00:00';
  periods.length = 0;
  await running(runReport, { dir }, { yes: true });
  assert.ok(periods.length === 4 && periods.every(period => period.until === first.until), JSON.stringify(periods));
  assert.equal(await fs.readFile(files[0], 'utf8'), text);
  for (const command of [runStart, runStatus, runCheck]) assert.match((await running(command, { dir })).output, /This period is finished: its file is .*contexa-poc-report\.json.*start --again/s);

  await running(runStart, { dir, again: true, yes: true, testAccount: 'trial' });
  const next = await loadTrial(dir);
  assert.deepEqual([next.round, next.started, next.exercises, next.reported], [2, '2027-04-15 09:00:00', [], undefined]);
  await saveTrial(dir, { ...next, share: 100, exercises: finishedExercises() });
  records.newest = () => '2027-05-01 09:00:00';
  const { output } = await running(runReport, { dir }, { yes: true });
  const second = path.join(trialFolder(dir), 'contexa-poc-report-2.json');
  assert.ok(output.includes(second) && output.includes('contexa-poc-result-2.html'));
  assert.equal((await fs.readJson(second)).round, 2);
  assert.equal(await fs.readFile(files[0], 'utf8'), text, 'the first file stays');
});

test('a period whose file would have too little in it goes on', async t => {
  const { dir, files, decisions } = await finished(t);
  records.sealedDuring = () => ({ decisions: decisions.slice(0, 19), words: new Set() });
  records.reviewsDuring = () => [];
  const { output } = await running(runReport, { dir });
  assert.match(output, /19 were kept for the file, and 20 are needed\. No file was written/);
  assert.equal(process.exitCode, 1);
  assert.equal((await loadTrial(dir)).reported, undefined);
  for (const file of files) assert.ok(!await fs.pathExists(file));
  records.sealedDuring = () => ({ decisions: decisions.slice(0, 20), words: new Set() });
  await running(runReport, { dir });
  assert.equal((await fs.readJson(files[0])).table.decisions, 20);
});

test('a second period that was begun with the first version of the command is the second one', async t => {
  const { dir, files } = await finished(t);
  const { round, terms, ...trial } = await loadTrial(dir);
  assert.deepEqual([round, terms], [1, 2]);
  await fs.writeFile(files[0], 'the file of the first period');
  await saveTrial(dir, { ...trial, agreedAt: new Date(Date.now() + 1000).toISOString() });
  assert.match((await running(runStatus, { dir })).output, /Next: contexa poc report/);
  await running(runReport, { dir }, { yes: true });
  assert.equal((await fs.readJson(path.join(trialFolder(dir), 'contexa-poc-report-2.json'))).round, 2);
  assert.equal(await fs.readFile(files[0], 'utf8'), 'the file of the first period');
  await running(runStart, { dir, again: true, yes: true, testAccount: 'trial' });
  assert.equal((await loadTrial(dir)).round, 3);
});

test('who runs the edition given on request has done a trial, also where the command no longer knows of it', async t => {
  const { dir } = await projectFor(t, { overview: () => ({ ...READY, mode: 'ENFORCE' }) });
  const saved = { ...store };
  t.after(() => Object.assign(store, saved));
  const { release, onRequest } = require('../src/core/model-catalog.json').adapter;
  const start = current => { store.modelState = async () => ({ current, previous: null, since: '2020-01-01T00:00:00.000Z' }); return running(runStart, { dir, yes: true, testAccount: 'trial' }); };
  for (const current of [null, release.commit, 'a1a1a1a1a1a1', 'f'.repeat(40)]) await assert.rejects(start(current), { code: 'POC_MODE' });
  assert.match((await start(onRequest.enterprise.commit)).output, /in ENFORCE mode, so it stops people during this period/);
  assert.match((await running(runStatus, { dir })).output, /in ENFORCE mode, so it stops people during this period/);
});

test('whoever has done one trial may go on while Contexa stops people, and nobody else', async t => {
  const { dir } = await finished(t, { overview: () => READY });
  records.overview = () => ({ ...READY, mode: 'ENFORCE' });
  await assert.rejects(running(runStart, { dir, again: true, yes: true, testAccount: 'trial' }), { code: 'POC_MODE' });
  assert.equal((await loadTrial(dir)).exercises.length, 12, 'the trial that is not finished is still there');
  await running(runReport, { dir }, { yes: true });
  const { output } = await running(runStart, { dir, again: true, yes: true, testAccount: 'trial' });
  assert.match(output, /in ENFORCE mode, so it stops people during this period/);
  await running(runStart, { dir, again: true, yes: true, testAccount: 'trial' });
  assert.equal((await loadTrial(dir)).round, 2, 'the second period begun over is still the second');

  records.decisionsOf = () => [];
  assert.match((await running(runCheck, { dir }, { kind: null })).output, /in ENFORCE mode: a request it stops is really stopped/);
  await saveTrial(dir, { ...await loadTrial(dir), share: 100, exercises: finishedExercises() });
  records.progress = () => ({ days: 20, decisions: 900, reviewed: 40, waiting: 0, shadow: 0, enforce: 900 });
  await running(runReport, { dir }, { yes: true });
  assert.equal((await fs.readJson(path.join(trialFolder(dir), 'contexa-poc-report-2.json'))).mode, 'enforce');
  assert.match(await fs.readFile(path.join(trialFolder(dir), 'contexa-poc-result-2.html'), 'utf8'), /could stop requests during this time/);
});

test('the file says which edition decided, and does not when that is not certain', async t => {
  const { dir, settings, files } = await finished(t);
  const text = await fs.readFile(settings, 'utf8');
  const saved = { ...store };
  t.after(() => Object.assign(store, saved));
  const local = require('../src/core/local-infra');
  const loadState = local.loadState;
  t.after(() => { local.loadState = loadState; });
  const trial = await loadTrial(dir);
  const told = async ({ current, since = '2020-01-01T00:00:00.000Z', url = 'http://127.0.0.1:18100', vllm = { port: 18100 } }) => {
    await saveTrial(dir, trial);
    await fs.remove(files[0]);
    store.modelState = async () => ({ current, previous: null, since });
    store.readEdition = async edition => (edition ? { edition, form: 'adapter', files: {} } : null);
    local.loadState = async () => ({ vllm });
    await fs.writeFile(settings, `${text}\n---\nspring:\n  ai:\n    openai:\n      base-url: ${url}\n`);
    await running(runReport, { dir }, { yes: true });
    return (await fs.readJson(files[0])).edition;
  };
  const { release, onRequest } = require('../src/core/model-catalog.json').adapter;
  assert.equal(await told({ current: release.commit }), `community ${release.version}`);
  assert.equal(await told({ current: onRequest.enterprise.commit }), `enterprise ${onRequest.enterprise.version}`);
  assert.equal(await told({ current: 'a1a1a1a1a1a1' }), 'own');
  assert.equal(await told({ current: 'f'.repeat(40) }), 'not known', 'a release that is newer than the command');
  assert.equal(await told({ current: release.commit, since: new Date(Date.now() + 1000).toISOString() }), 'more than one', 'changed after the trial began');
  assert.equal(await told({ current: release.commit, url: 'http://gpu.internal:18100' }), 'not known', 'the server of another computer');
  assert.equal(await told({ current: null }), 'not known');
  store.modelState = async () => ({ current: onRequest.enterprise.commit, previous: release.commit, since: new Date(Date.now() + 1000).toISOString() });
  await saveTrial(dir, { ...trial, reported: { at: 'x', until: '2027-01-15 09:00:00', edition: `community ${release.version}` } });
  await running(runReport, { dir }, { yes: true });
  assert.equal((await fs.readJson(files[0])).edition, `community ${release.version}`, 'made again, it is the edition of those days');
  await saveTrial(dir, trial);
  assert.match((await running(runStatus, { dir })).output, /The file of this period was made with an earlier version/);
  await fs.remove(files[0]);
  assert.match((await running(runStatus, { dir })).output, /The model was changed during this period/);
});

test('who agreed to less sees the longer list before a file is written', async t => {
  const { dir, files } = await finished(t);
  const { terms, round, ...first } = await loadTrial(dir);
  assert.deepEqual([terms, round], [2, 1]);
  await saveTrial(dir, first);
  const refused = await running(runReport, { dir }, { yes: false });
  assert.match(refused.output, /a little more than when you began[\s\S]*version of Contexa and of its model/);
  assert.ok(!await fs.pathExists(files[0]));
  await running(runReport, { dir }, { yes: true });
  assert.deepEqual(faults(await fs.readJson(files[0])), []);
});

test('a file of the first version of the command is not made longer, and a new period follows it', async t => {
  const { dir, files } = await finished(t);
  await fs.writeFile(files[0], 'the file that was sent');
  const again = await running(runReport, { dir });
  assert.match(again.output, /made with an earlier version of contexa: .*contexa-poc-report\.json/);
  for (const command of [runStart, runStatus, runCheck]) {
    const { output } = await running(command, { dir });
    assert.match(output, /made with an earlier version of contexa: .*contexa-poc-report\.json/);
    assert.doesNotMatch(output, /makes the same file again/);
  }
  assert.equal(await fs.readFile(files[0], 'utf8'), 'the file that was sent');
  await running(runStart, { dir, again: true, yes: true, testAccount: 'trial' });
  assert.equal((await loadTrial(dir)).round, 2);
});

test('when the engine no longer keeps the records of a finished period, the file that was made is named', async t => {
  const { dir, files } = await finished(t);
  await running(runReport, { dir }, { yes: true });
  const text = await fs.readFile(files[0], 'utf8');
  records.progress = () => ({ days: 3, decisions: 90, reviewed: 2, waiting: 0 });
  const { output } = await running(runReport, { dir });
  assert.match(output, /no longer all there.*contexa-poc-report\.json/s);
  assert.equal(await fs.readFile(files[0], 'utf8'), text);
});
