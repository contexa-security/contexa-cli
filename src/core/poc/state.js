'use strict';

// What is kept of a trial between the commands, in the Contexa folder of this computer and never in the project, and the one setting
// a trial adds to the project: how large a share of the ordinary allowed decisions the engine keeps.

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const { isContexaSettings } = require('../injector/config');
const { canonicalProjectKey } = require('../local-infra');
const { INSTALL_MODES, acquireInstallLock, loadManifest, recordChange, releaseInstallLock, sha256FileSync, toRelative } = require('../manifest');
const { osContexaHome } = require('../project');
const { configValue } = require('../project-settings');

const SHARE_KEY = 'contexa.pqa.oss.sealed-evidence.sample-percent';
// What should be kept in a day. One decision takes about 65 KB, so two weeks of them are less than 200 MB.
const KEPT_A_DAY = 200;
// Nothing is recorded yet. The engine keeps the first 1000 decisions after each start whatever the share is, which is enough for a small
// application, and a large one stays below 130 MB a day up to 10000 requests.
const SHARE_UNKNOWN = 20;

// A folder for each project, named after it; the end tells two projects of the same name apart.
function trialFolder(projectDir) {
  const key = canonicalProjectKey(projectDir);
  const name = path.basename(key).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  return path.join(osContexaHome(), 'poc', `${name}-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 6)}`);
}

const stateFile = projectDir => path.join(trialFolder(projectDir), 'state.json');

async function loadTrial(projectDir) {
  return await fs.pathExists(stateFile(projectDir)) ? fs.readJson(stateFile(projectDir)) : null;
}

async function saveTrial(projectDir, trial) {
  await fs.ensureDir(trialFolder(projectDir));
  await fs.writeJson(stateFile(projectDir), trial, { spaces: 2 });
}

const shareFor = decisionsADay => (decisionsADay > 0 ? Math.min(100, Math.max(1, Math.ceil((KEPT_A_DAY / decisionsADay) * 100))) : SHARE_UNKNOWN);

// The share the files of the project set, or null.
function shareSet(settings) {
  const value = Number(configValue(settings.settingsFile, settings.hostFiles, SHARE_KEY));
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : null;
}

// Adds the share to Contexa's own settings file, as a part of its own at the end, so that `contexa reset` takes it away with the rest.
// False when that file is not there as contexa left it: then the customer adds the lines, and no edit of theirs is touched.
async function writeShare(installRoot, settings, share) {
  const file = settings.settingsFile;
  if (!installRoot || !file || !isContexaSettings(await fs.readFile(file, 'utf8'))) return false;
  const lock = await acquireInstallLock(installRoot, INSTALL_MODES.NORMAL, 'poc start');
  try {
    const manifest = await loadManifest(installRoot, INSTALL_MODES.NORMAL);
    const entry = manifest.files.find(item => item.relativePath === toRelative(installRoot, file));
    if (!entry || entry.currentChecksum !== sha256FileSync(file)) return false;
    const text = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, `${text}${text.endsWith('\n') ? '' : '\n'}${['---', '# Added by `contexa poc start`: how much of the ordinary allowed decisions is kept.',
      'contexa:', '  pqa:', '    oss:', '      sealed-evidence:', `        sample-percent: ${share}`, ''].join('\n')}`);
    await recordChange(installRoot, file, { kind: entry.kind, reason: 'contexa poc start' });
    return true;
  } finally {
    await releaseInstallLock(lock);
  }
}

module.exports = { SHARE_KEY, loadTrial, saveTrial, shareFor, shareSet, trialFolder, writeShare };
