'use strict';

// The first questions of contexa init: a sample or a project of one's own, where that project is, and who signs people in.

process.env.CONTEXA_LANG = 'en';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const inquirer = require('inquirer');

const { findApplication } = require('../src/core/init-application');
const { askMode } = require('../src/core/init-questions');
const { usesProtectable } = require('../src/core/detector');
const { statePath } = require('../src/core/local-infra');
const { createSampleProject } = require('../src/core/sample-project');
const { createSandbox, cliEnv, createGradleProject, snapshotDirectory } = require('./harness');

async function sandboxFor(t) {
  const sandbox = await createSandbox('ctxa-questions-');
  const saved = { env: { ...process.env }, cwd: process.cwd() };
  Object.assign(process.env, cliEnv(sandbox));
  t.after(async () => {
    process.chdir(saved.cwd);
    for (const key of Object.keys(process.env)) if (!(key in saved.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
    await fs.remove(sandbox.root);
  });
  return sandbox;
}

// Runs an action with the answers given by question name; returns what was asked as { name, answers: [value, ...] }.
async function answering(answers, action) {
  const asked = [];
  const saved = { prompt: inquirer.prompt, log: console.log };
  inquirer.prompt = async ([question]) => {
    asked.push({ name: question.name, answers: (question.choices || []).map(choice => choice.value), question });
    assert.ok(question.name in answers, `unexpected question: ${question.name}`);
    return { [question.name]: answers[question.name] };
  };
  console.log = () => {};
  try { return { result: await action(), asked }; } finally { inquirer.prompt = saved.prompt; console.log = saved.log; }
}

test('in a folder with a project a new sample is recommended first, and is made beside the project', async t => {
  const sandbox = await sandboxFor(t);
  const project = await createGradleProject(path.join(sandbox.root, 'work'), 'shop');
  const before = await snapshotDirectory(project);
  process.chdir(project);
  const sample = await answering({ where: 'sample' }, () => findApplication({}, true));
  assert.deepEqual(sample.asked.map(item => item.answers), [['sample', 'own']]);
  assert.match(sample.asked[0].question.choices[1].name, /^This project: shop\n.*Recommended once you know what Contexa does\./);
  assert.equal(path.basename(sample.result.installRoot), 'contexa-demo');
  assert.equal(path.dirname(sample.result.installRoot), path.dirname(process.cwd()));
  assert.deepEqual(await snapshotDirectory(project), before);

  const own = await answering({ where: 'own' }, () => findApplication({}, true));
  assert.equal(own.result.installRoot, process.cwd());
  assert.equal(own.result.project.createdSample, undefined);
  assert.deepEqual((await answering({}, () => findApplication({ dir: project }, true))).asked, [], '--dir names the project');
});

test('somebody who set Contexa up before is recommended the project itself', async t => {
  const sandbox = await sandboxFor(t);
  const project = await createGradleProject(sandbox.root, 'shop');
  await fs.outputJson(statePath(), { version: 1, projects: { earlier: { database: 'contexa_earlier' } } });
  process.chdir(project);
  const { asked } = await answering({ where: 'own' }, () => findApplication({}, true));
  assert.deepEqual(asked[0].answers, ['own', 'sample']);
  assert.doesNotMatch(asked[0].question.choices[0].name, /once you know/);
});

test('in an empty folder a project of one\'s own is asked for by its path', async t => {
  const sandbox = await sandboxFor(t);
  const project = await createGradleProject(sandbox.root, 'shop');
  const empty = path.join(sandbox.root, 'empty');
  await fs.ensureDir(empty);
  process.chdir(empty);
  const { asked, result } = await answering({ where: 'own', folder: `"${project}"` }, () => findApplication({}, true));
  assert.deepEqual(asked.map(item => item.name), ['where', 'folder']);
  assert.equal(result.installRoot, path.resolve(project));
  const { validate } = asked[1].question;
  assert.equal(await validate(project), true);
  assert.match(await validate(path.join(sandbox.root, 'none')), /no folder/);
  assert.match(await validate(empty), /no Spring Boot project/);
  assert.deepEqual(await fs.readdir(empty), []);
});

test('a sample that was left behind is set up as the sample, without the first question', async t => {
  const sandbox = await sandboxFor(t);
  const { projectDir } = await createSampleProject(path.join(sandbox.root, 'demo'));
  process.chdir(projectDir);
  const { asked, result } = await answering({}, () => findApplication({}, true));
  assert.deepEqual(asked, []);
  assert.equal(result.project.createdSample, true);
  assert.equal(result.project.sampleApp.main, 'DemoApplication');
});

test('FULL is recommended to an application without a sign-in, SANDBOX to one that has it', async () => {
  const order = async project => (await answering({ mode: 'full' }, () => askMode(project))).asked[0].answers;
  assert.deepEqual(await order({}), ['full', 'sandbox']);
  assert.deepEqual(await order({ hasHostSecurityFilterChain: true }), ['sandbox', 'full']);
  assert.deepEqual(await order({ hostDefinesUsers: true }), ['sandbox', 'full']);
  assert.deepEqual(await order({ hostSecurityAlternative: 'org.apache.shiro:shiro-core' }), ['sandbox', 'full']);
});

test('usesProtectable: the annotation in a class of any module, not in a comment or in a build folder', async t => {
  const sandbox = await sandboxFor(t);
  const write = (file, text) => fs.outputFile(path.join(sandbox.root, 'app', file), text);
  await write('build/generated/A.java', '@Protectable class A {}');
  await write('web/src/main/java/a/B.java', '// @Protectable\nclass B { String s = "@Protectable"; }');
  assert.equal(await usesProtectable(path.join(sandbox.root, 'app')), false);
  await write('core/src/main/java/a/build/C.java', 'class C { @Protectable(sync = true) void c() {} }');
  assert.equal(await usesProtectable(path.join(sandbox.root, 'app')), true);
});
