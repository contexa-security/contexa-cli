'use strict';

// A small Spring Boot 4 application to try Contexa with, created when `contexa init` runs in a
// folder without a Spring Boot project: documents to open in the browser, whose sources are in
// templates/sample-app.js. Its Spring Boot version is the one in the release manifest, which a project
// generator need not offer, so this is the shortest way to a working first run. The web starter has its
// Spring Boot 4 name (spring-boot-starter-webmvc).
//
// Maven with the script-only wrapper: nothing but Java 17+ has to be installed.

const fs = require('fs-extra');
const path = require('path');
const { MVNW, MVNW_CMD, WRAPPER_PROPERTIES } = require('../templates/maven-wrapper');
const { plainFiles, contexaFiles } = require('../templates/sample-app');
const { getLocale } = require('./i18n');
const releaseManifest = require('../../release-manifest.json');

const SAMPLE_SPRING_BOOT_VERSION = (releaseManifest.dependencyVersions
  && releaseManifest.dependencyVersions.sampleSpringBoot) || '4.2.0';
const SUBFOLDER = 'contexa-demo';

// An application name starting with "contexa-" makes Contexa treat the application as its own
// (strict capability checks), so such names are avoided.
function applicationName(folderName) {
  const cleaned = String(folderName || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned.startsWith('contexa')) return 'demo';
  return /^[a-z]/.test(cleaned) ? cleaned : `app-${cleaned}`;
}

function className(name) {
  return name.split('-').filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join('') + 'Application';
}

function packageName(name) {
  return `com.example.${name.replace(/[^a-z0-9]/g, '') || 'demo'}`;
}

async function isEmpty(dir) {
  const entries = (await fs.pathExists(dir)) ? await fs.readdir(dir) : [];
  return entries.every(entry => entry.startsWith('.'));
}

// Where the sample goes: the folder itself when it is empty, otherwise a new subfolder.
async function sampleTarget(dir) {
  if (await isEmpty(dir)) return path.resolve(dir);
  for (let number = 1; ; number++) {
    const target = path.resolve(dir, number === 1 ? SUBFOLDER : `${SUBFOLDER}-${number}`);
    if (await isEmpty(target)) return target;
  }
}

const toFile = (dir, relative) => path.join(dir, ...relative.split('/'));

async function writeFiles(dir, files) {
  for (const [relative, content] of Object.entries(files)) {
    const file = toFile(dir, relative);
    await fs.ensureDir(path.dirname(file));
    await fs.writeFile(file, content);
  }
}

function sampleApp(targetDir, locale) {
  const name = applicationName(path.basename(targetDir));
  return { name, app: { pkg: packageName(name), main: className(name), locale } };
}

function sampleFiles({ name, app }) {
  return {
    ...plainFiles(app),
    'pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>${SAMPLE_SPRING_BOOT_VERSION}</version>
        <relativePath/>
    </parent>
    <groupId>com.example</groupId>
    <artifactId>${name}</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <name>${name}</name>
    <properties>
        <java.version>17</java.version>
    </properties>
    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-webmvc</artifactId>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-thymeleaf</artifactId>
        </dependency>
    </dependencies>
    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
            </plugin>
        </plugins>
    </build>
</project>
`,
    '.gitignore': ['target/', '.idea/', '*.iml', '.vscode/', '.DS_Store', ''].join('\n'),
    '.mvn/wrapper/maven-wrapper.properties': WRAPPER_PROPERTIES,
    'mvnw': MVNW,
    'mvnw.cmd': MVNW_CMD,
    'src/main/resources/application.properties': [
      `spring.application.name=${name}`,
      '# Sample accounts for trying Contexa on this computer (shared password 1111).',
      '# Never turn this on for a real deployment.',
      'contexa.iam.seed.accounts.enabled=true',
      '',
    ].join('\n'),
  };
}

async function createSampleProject(targetDir) {
  if (!await isEmpty(targetDir)) {
    const error = new Error(`SAMPLE_TARGET_NOT_EMPTY ${targetDir}`);
    error.code = 'SAMPLE_TARGET_NOT_EMPTY';
    error.messageKey = 'sample.error.notEmpty';
    error.messageArgs = [targetDir];
    throw error;
  }
  const sample = sampleApp(targetDir, getLocale());
  await writeFiles(targetDir, sampleFiles(sample));
  await fs.chmod(path.join(targetDir, 'mvnw'), 0o755);
  return { projectDir: targetDir, ...sample };
}

// The sample of an earlier contexa init in this folder as it was made, or null: one that was interrupted before Contexa
// was added, or one that contexa reset took Contexa out of. It is the sample still, not a project of one's own.
async function untouchedSample(dir) {
  for (const locale of ['ko', 'en']) {
    const sample = sampleApp(dir, locale);
    const same = await Promise.all(Object.entries(sampleFiles(sample)).map(async ([relative, content]) =>
      await fs.readFile(toFile(dir, relative), 'utf8').catch(() => null) === content));
    if (same.every(Boolean)) return { projectDir: path.resolve(dir), ...sample };
  }
  return null;
}

// Takes the sample away again when nothing was set up in it. A file that was not made for the sample stays, and so does
// its folder.
async function removeSample({ projectDir, name, app }, existed) {
  for (const relative of Object.keys(sampleFiles({ name, app }))) {
    await fs.remove(toFile(projectDir, relative));
    for (let dir = path.posix.dirname(relative); dir !== '.'; dir = path.posix.dirname(dir)) {
      await fs.rmdir(toFile(projectDir, dir)).catch(() => {});
    }
  }
  if (!existed) await fs.rmdir(projectDir).catch(() => {});
}

// The files of the sample that use Contexa: they compile only with its dependencies, so init writes them when it adds
// those, and records them as its own for `contexa reset`.
function sampleContexaFiles(projectDir, app, securityMode) {
  return Object.entries(contexaFiles({ ...app, securityMode }))
    .map(([relative, content]) => ({ filePath: toFile(projectDir, relative), content }));
}

// The method of the sample Contexa decides on.
function sampleProtectedSource(projectDir, app) {
  return toFile(projectDir, `src/main/java/${app.pkg.split('.').join('/')}/DocumentService.java`);
}

module.exports = {
  SAMPLE_SPRING_BOOT_VERSION,
  applicationName,
  sampleTarget,
  createSampleProject,
  untouchedSample,
  removeSample,
  sampleContexaFiles,
  sampleProtectedSource,
};
