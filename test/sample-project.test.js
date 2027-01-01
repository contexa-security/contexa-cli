'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');

const {
  SAMPLE_SPRING_BOOT_VERSION,
  applicationName,
  sampleTarget,
  createSampleProject,
  sampleProtectedSource,
  untouchedSample,
  removeSample,
} = require('../src/core/sample-project');
const { MVNW, MVNW_CMD, WRAPPER_PROPERTIES } = require('../src/templates/maven-wrapper');
const { detectSpringProject } = require('../src/core/detector');
const { bootSupport } = require('../src/core/init-application');
const releaseManifest = require('../release-manifest.json');
const en = require('../src/i18n/en.json');

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ctxa-sample-'));
}

test('applicationName: lower-case kebab name, never one starting with contexa', () => {
  assert.equal(applicationName('shop'), 'shop');
  assert.equal(applicationName('My Shop!'), 'my-shop');
  assert.equal(applicationName('Order_Service'), 'order-service');
  assert.equal(applicationName('contexa'), 'demo');
  assert.equal(applicationName('contexa-demo'), 'demo');
  assert.equal(applicationName('Contexa-Playground'), 'demo');
  assert.equal(applicationName('123shop'), 'app-123shop');
  assert.equal(applicationName('한글폴더'), 'demo');
  assert.equal(applicationName(''), 'demo');
  assert.equal(applicationName(undefined), 'demo');
});

test('sampleTarget: an empty (or hidden-only, or missing) folder is used as is, otherwise contexa-demo inside it', async () => {
  const dir = await tempDir();
  try {
    assert.equal(await sampleTarget(dir), path.resolve(dir));
    await fs.ensureDir(path.join(dir, '.git'));
    await fs.writeFile(path.join(dir, '.DS_Store'), '');
    assert.equal(await sampleTarget(dir), path.resolve(dir), 'hidden entries do not count');
    const missing = path.join(dir, 'not-yet');
    assert.equal(await sampleTarget(missing), path.resolve(missing));
    await fs.writeFile(path.join(dir, 'notes.txt'), 'mine');
    assert.equal(await sampleTarget(dir), path.join(path.resolve(dir), 'contexa-demo'));
  } finally { await fs.remove(dir); }
});

test('createSampleProject writes a Spring Boot 4.2 Maven application with the script-only wrapper', async () => {
  const dir = await tempDir();
  try {
    const target = path.join(dir, 'Shop');
    const result = await createSampleProject(target);
    assert.equal(result.projectDir, target);
    assert.equal(result.name, 'shop');
    assert.deepEqual({ pkg: result.app.pkg, main: result.app.main }, { pkg: 'com.example.shop', main: 'ShopApplication' });

    assert.equal(SAMPLE_SPRING_BOOT_VERSION, releaseManifest.dependencyVersions.sampleSpringBoot);
    assert.equal(SAMPLE_SPRING_BOOT_VERSION, '4.2.0');
    const pom = await fs.readFile(path.join(target, 'pom.xml'), 'utf8');
    assert.match(pom, /<parent>\s*<groupId>org\.springframework\.boot<\/groupId>\s*<artifactId>spring-boot-starter-parent<\/artifactId>\s*<version>4\.2\.0<\/version>/);
    assert.match(pom, /<artifactId>shop<\/artifactId>/);
    assert.match(pom, /<java\.version>17<\/java\.version>/);
    assert.match(pom, /<artifactId>spring-boot-starter-webmvc<\/artifactId>/);
    assert.doesNotMatch(pom, /<artifactId>spring-boot-starter-web<\/artifactId>/, 'not the name Spring Boot 4 deprecated');
    assert.match(pom, /<artifactId>spring-boot-maven-plugin<\/artifactId>/);

    const properties = await fs.readFile(path.join(target, 'src/main/resources/application.properties'), 'utf8');
    assert.match(properties, /^spring\.application\.name=shop$/m);
    assert.match(properties, /^contexa\.iam\.seed\.accounts\.enabled=true$/m);

    const mvnw = await fs.readFile(path.join(target, 'mvnw'), 'utf8');
    assert.equal(mvnw, MVNW);
    assert.ok(mvnw.startsWith('#!/bin/sh\n'));
    assert.match(mvnw, /Apache Maven Wrapper startup batch script, version 3\.3\.4/);
    assert.equal(await fs.readFile(path.join(target, 'mvnw.cmd'), 'utf8'), MVNW_CMD);
    assert.equal(await fs.readFile(path.join(target, '.mvn/wrapper/maven-wrapper.properties'), 'utf8'), WRAPPER_PROPERTIES);
    assert.match(WRAPPER_PROPERTIES, /distributionUrl=/);
    if (process.platform !== 'win32') {
      assert.ok(((await fs.stat(path.join(target, 'mvnw'))).mode & 0o111) !== 0, 'mvnw is executable');
    }
    assert.match(await fs.readFile(path.join(target, '.gitignore'), 'utf8'), /^target\/$/m);

    const main = await fs.readFile(path.join(target, 'src/main/java/com/example/shop/ShopApplication.java'), 'utf8');
    assert.match(main, /^package com\.example\.shop;$/m);
    assert.match(main, /@SpringBootApplication\npublic class ShopApplication \{/);
    assert.match(main, /SpringApplication\.run\(ShopApplication\.class, args\)/);
    const classes = path.join(target, 'src/main/java/com/example/shop');
    for (const name of await fs.readdir(classes)) {
      const source = await fs.readFile(path.join(classes, name), 'utf8');
      assert.doesNotMatch(source, /@Protectable|io\.contexa/, `${name}: the sample starts as plain Spring Boot, so it compiles after a reset`);
    }
    const service = sampleProtectedSource(target, result.app);
    assert.equal(service, path.join(classes, 'DocumentService.java'));
    assert.match(await fs.readFile(service, 'utf8'), /public Document open\(Document document\)/);
    assert.match(pom, /<artifactId>spring-boot-starter-thymeleaf<\/artifactId>/);
    for (const page of ['templates/documents.html', 'templates/document.html', 'static/css/app.css']) {
      assert.ok(await fs.pathExists(path.join(target, 'src/main/resources', page)), page);
    }
  } finally { await fs.remove(dir); }
});

test('the sample is what init expects: Spring Boot 4.2, one main class, no database of its own', async () => {
  const dir = await tempDir();
  try {
    const target = path.join(dir, 'contexa-demo');
    const { name } = await createSampleProject(target);
    assert.equal(name, 'demo');
    const project = await detectSpringProject(target, { probeDocker: false });
    assert.equal(project.isSpring, true);
    assert.equal(project.buildTool, 'maven');
    assert.equal(project.projectName, 'demo');
    assert.equal(project.springBootVersion, SAMPLE_SPRING_BOOT_VERSION);
    assert.equal(bootSupport(project.springBootVersion), 'supported', 'init does not refuse its own sample');
    assert.deepEqual(project.mainApplicationCandidates.map(file => path.relative(target, file).split(path.sep).join('/')),
      ['src/main/java/com/example/demo/DemoApplication.java']);
    assert.equal(project.hasHostSecurityFilterChain, false);
    assert.equal(project.hostOwnsDatabase, false);
    assert.ok(project.hostConfigKeys.has('contexa.iam.seed.accounts.enabled'));
  } finally { await fs.remove(dir); }
});

test('createSampleProject refuses a folder that already has files and writes nothing', async () => {
  const dir = await tempDir();
  try {
    await fs.writeFile(path.join(dir, 'README.md'), '# mine\n');
    await assert.rejects(createSampleProject(dir), error => {
      assert.equal(error.code, 'SAMPLE_TARGET_NOT_EMPTY');
      assert.equal(error.messageKey, 'sample.error.notEmpty');
      assert.deepEqual(error.messageArgs, [dir]);
      assert.equal(typeof en[error.messageKey], 'string');
      return true;
    });
    assert.deepEqual(await fs.readdir(dir), ['README.md']);

    // Hidden entries alone do not make it non-empty.
    const hiddenOnly = path.join(dir, 'hidden-only');
    await fs.ensureDir(path.join(hiddenOnly, '.git'));
    await createSampleProject(hiddenOnly);
    assert.ok(await fs.pathExists(path.join(hiddenOnly, 'pom.xml')));
  } finally { await fs.remove(dir); }
});

test('injectSampleProtectable adds @Protectable idempotently while leaving sample base reversible', async () => {
  const { injectSampleProtectable } = require('../src/core/injector/build');
  const dir = await tempDir();
  try {
    const target = path.join(dir, 'Shop');
    const sample = await createSampleProject(target);
    const service = sampleProtectedSource(target, sample.app);
    const before = await fs.readFile(service, 'utf8');
    assert.doesNotMatch(before, /@Protectable/);

    const first = await injectSampleProtectable(service);
    assert.equal(first.changed, true);
    const after = await fs.readFile(service, 'utf8');
    assert.match(after, /^import io\.contexa\.contexacommon\.annotation\.Protectable;$/m);
    assert.match(after, /^\s+@Protectable\(sync = true\)\r?\n\s+public Document open\(/m);

    const second = await injectSampleProtectable(service);
    assert.equal(second.changed, false);
    assert.equal(await fs.readFile(service, 'utf8'), after);
  } finally { await fs.remove(dir); }
});

test('the sample is recognized while it is as it was made, and is taken away without the files of others', async () => {
  const dir = await tempDir();
  try {
    const target = path.join(dir, 'Shop');
    const made = await createSampleProject(target);
    assert.deepEqual(await untouchedSample(target), made);
    await fs.appendFile(path.join(target, 'pom.xml'), '<!-- mine -->\n');
    assert.equal(await untouchedSample(target), null, 'an edited sample is a project of one\'s own');
    assert.equal(await untouchedSample(dir), null);

    await fs.outputFile(path.join(target, 'src/main/java/com/example/shop/Mine.java'), 'class Mine {}\n');
    await removeSample(made, false);
    assert.deepEqual(await fs.readdir(target, { recursive: true }).then(all => all.filter(name => name.endsWith('.java')).map(name => path.basename(name))), ['Mine.java']);
    await fs.remove(target);
    await createSampleProject(target);
    await removeSample(made, false);
    assert.equal(await fs.pathExists(target), false, 'nothing is left of it');
  } finally { await fs.remove(dir); }
});
