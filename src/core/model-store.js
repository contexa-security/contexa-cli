'use strict';

// The editions of the Contexa model on this computer.
//
//   <Contexa home>/models/contexa-l1/<edition>/   adapter_config.json, adapter_model.safetensors, model.json
//   <Contexa home>/models/contexa-l1/active.json  which edition the model server runs, and the one before it
//
// The base model is a public one the server downloads itself at a pinned commit; an edition is the adapter Contexa trained
// on it. An edition is named after what is in it: the commit of a published release, or a short identifier made of the
// sha256 of a local adapter's files. model.json keeps the sha256 of every file, so a changed file is found later.

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const { pipeline } = require('stream/promises');
const { catalog } = require('./hardware-probe');
const { REPOSITORY, download, hubUrl } = require('./hugging-face');
const { DEDICATED_MODEL } = require('./injector/config');
const { modelError } = require('./model-error');
const { osContexaHome } = require('./project');

const CONFIG_FILE = 'adapter_config.json';
const ADAPTER_FILES = [CONFIG_FILE, 'adapter_model.safetensors'];
const EDITION = /^(?:[0-9a-f]{12}|[0-9a-f]{40})$/;
const SHA256 = /^[0-9a-f]{64}$/;

function storeDir() {
  return path.join(osContexaHome(), 'models', DEDICATED_MODEL);
}

function editionDir(edition) {
  return path.join(storeDir(), edition);
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

// --- what is installed ------------------------------------------------------------------------

const isEditionName = value => EDITION.test(value || '');

async function modelState() {
  const state = await fs.readJson(path.join(storeDir(), 'active.json')).catch(() => ({}));
  const edition = value => (isEditionName(value) ? value : null);
  return { current: edition(state.current), previous: edition(state.previous) };
}

async function setModelState({ current, previous }) {
  const file = path.join(storeDir(), 'active.json');
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.outputFile(temporary, JSON.stringify({ current, previous }, null, 2) + '\n');
  await fs.move(temporary, file, { overwrite: true });
}

// The record of an installed edition with its folder, or null.
async function readEdition(edition) {
  if (!edition) return null;
  const record = await fs.readJson(path.join(editionDir(edition), 'model.json')).catch(() => null);
  return record && record.files ? { ...record, dir: editionDir(edition) } : null;
}

async function activeModel() {
  return readEdition((await modelState()).current);
}

// The files of an edition that are missing or no longer have the sha256 they were installed with.
async function changedFiles(record) {
  const changed = [];
  for (const [name, expected] of Object.entries(record.files)) {
    const actual = await sha256File(path.join(record.dir, name)).catch(() => null);
    if (actual !== expected.sha256) changed.push(name);
  }
  return changed;
}

async function removeEdition(edition) {
  await fs.remove(editionDir(edition));
}

// --- where an edition comes from --------------------------------------------------------------

// A source is { edition, files: { name: sha256 }, origin } plus where to read the files: `folder` or `urlOf`.

async function folderSource(folder) {
  const dir = path.resolve(folder);
  const missing = [];
  for (const name of ADAPTER_FILES) {
    if (!await fs.stat(path.join(dir, name)).then(stat => stat.isFile(), () => false)) missing.push(name);
  }
  if (missing.length) throw modelError('MODEL_ADAPTER_INCOMPLETE', 'models.error.adapterIncomplete', dir, missing.join(', '));
  adapterRank(await readAdapterConfig(path.join(dir, CONFIG_FILE)));
  const files = {};
  for (const name of ADAPTER_FILES) files[name] = await sha256File(path.join(dir, name));
  const edition = crypto.createHash('sha256')
    .update(ADAPTER_FILES.map(name => `${files[name]}  ${name}\n`).join('')).digest('hex').slice(0, 12);
  return { edition, files, folder: dir, origin: { type: 'folder', path: dir } };
}

// The published release the catalog names, or null while it names none. A release is a repository, the commit (never a
// branch or a tag, which can move to other files) and the sha256 of each file; anything less is refused.
function releaseSource(release) {
  const { repository, commit, files } = release || {};
  const names = Object.keys(files || {});
  if (!repository && !commit && names.length === 0) return null;
  const complete = REPOSITORY.test(repository || '') && /^[0-9a-f]{40}$/.test(commit || '')
    && ADAPTER_FILES.every(name => names.includes(name))
    && names.every(name => /^\w[\w.-]*$/.test(name) && SHA256.test(files[name]));
  if (!complete) throw modelError('MODEL_RELEASE_INVALID', 'models.error.releaseInvalid');
  return {
    edition: commit,
    files,
    // Also from a mirror: the sha256 decides whether a file is used.
    urlOf: name => `${hubUrl()}/${repository}/resolve/${commit}/${name}`,
    origin: { type: 'release', repository, commit },
  };
}

async function readAdapterConfig(file) {
  const config = await fs.readJson(file).catch(() => null);
  if (!config) throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.adapterUnreadable', CONFIG_FILE);
  return config;
}

// The adapter's LoRA rank; an adapter of another base model would load and decide at random, so it is refused.
function adapterRank(config) {
  const base = config.base_model_name_or_path;
  if (base !== catalog.adapter.baseModel) {
    throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.adapterBase', base || '-', catalog.adapter.baseModel);
  }
  if (!Number.isInteger(config.r) || config.r < 1) {
    throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.adapterUnreadable', CONFIG_FILE);
  }
  return config.r;
}

// --- placing an edition -----------------------------------------------------------------------

// Whether the edition is there already with every file intact.
async function isPlaced(source) {
  const record = await readEdition(source.edition);
  return Boolean(record)
    && Object.entries(source.files).every(([name, sha256]) => record.files[name] && record.files[name].sha256 === sha256)
    && (await changedFiles(record)).length === 0;
}

// Copies or downloads the files into a folder of their own, compares each with its sha256, and only then gives the folder
// its edition's name. A file that differs, or a stop in between, leaves no edition behind.
async function placeEdition(source) {
  if (await isPlaced(source)) return readEdition(source.edition);
  const staging = path.join(storeDir(), `.incoming-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  await fs.ensureDir(staging);
  try {
    const files = {};
    for (const [name, expected] of Object.entries(source.files)) {
      const target = path.join(staging, name);
      if (source.folder) await fs.copyFile(path.join(source.folder, name), target);
      else await download(source.urlOf(name), target);
      const sha256 = await sha256File(target);
      if (sha256 !== expected) throw modelError('MODEL_HASH_MISMATCH', 'models.error.hashMismatch', name, expected, sha256);
      files[name] = { sha256, bytes: (await fs.stat(target)).size };
    }
    const record = {
      schemaVersion: 1,
      model: DEDICATED_MODEL,
      edition: source.edition,
      origin: source.origin,
      baseModel: catalog.adapter.baseModel,
      baseRevision: catalog.adapter.baseRevision,
      rank: adapterRank(await readAdapterConfig(path.join(staging, CONFIG_FILE))),
      files,
      installedAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(staging, 'model.json'), JSON.stringify(record, null, 2) + '\n');
    await fs.move(staging, editionDir(source.edition), { overwrite: true });
    return readEdition(source.edition);
  } finally {
    await fs.remove(staging).catch(() => {});
  }
}

module.exports = {
  activeModel,
  changedFiles,
  editionDir,
  folderSource,
  isEditionName,
  isPlaced,
  modelError,
  modelState,
  placeEdition,
  readEdition,
  releaseSource,
  removeEdition,
  setModelState,
  sha256File,
};
