'use strict';

// The editions of the Contexa model on this computer.
//
//   <Contexa home>/models/contexa-l1/<edition>/   the files of the edition, model.json
//   <Contexa home>/models/contexa-l1/active.json  which edition the model server runs, and the one before it
//
// An edition has one of two forms. An adapter is what Contexa trained: the server loads it onto the public base model, which it
// downloads itself at a pinned commit. A merged model has the adapter in it and was made 4 bits beforehand: a graphics card of
// 8 GB runs it as it is, without the base model. A GGUF file is the same merged model for Ollama, on a computer without such a
// card. An edition is named after what is in it: the commit of a published release, or
// a short identifier made of the sha256 of a local folder's files. model.json keeps the sha256 of every file, so a changed file
// is found later.

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');
const { pipeline } = require('stream/promises');
const { ggufValues } = require('./gguf');
const { catalog } = require('./hardware-probe');
const { REPOSITORY, download, hubUrl, readToken } = require('./hugging-face');
const { DEDICATED_MODEL } = require('./injector/config');
const { modelError } = require('./model-error');
const { osContexaHome } = require('./project');

const CONFIG_FILE = 'adapter_config.json';
const ADAPTER = 'adapter';
const MERGED_4BIT = 'merged-4bit';
const GGUF = 'gguf';
const MODEL_CONFIG = 'config.json';
// What an edition of each form cannot do without.
const NEEDED = {
  [ADAPTER]: [CONFIG_FILE, 'adapter_model.safetensors'],
  [MERGED_4BIT]: [MODEL_CONFIG, 'model.safetensors', 'tokenizer.json', 'tokenizer_config.json'],
  [GGUF]: [],
};
// Where the files of a form lie in a published repository.
const FOLDER = { [ADAPTER]: '', [MERGED_4BIT]: `${MERGED_4BIT}/`, [GGUF]: `${GGUF}/` };
const isGguf = name => name.endsWith('.gguf');
const FILE_NAME = /^\w[\w.-]*$/;
const EDITION = /^(?:[0-9a-f]{12}|[0-9a-f]{40})$/;
const SHA256 = /^[0-9a-f]{64}$/;
// The kinds of files a model is made of. None of them can run code when it is read; Python's own format (pickle: .bin, .pt, .pkl and
// others) can, so a file of any other kind is not taken into an edition and does not reach the model server.
const PLAIN = /\.(?:safetensors|gguf|json|jinja|txt)$/;
// What the reader of the format accepts at most: https://github.com/huggingface/safetensors#format
const LARGEST_HEADER = 100 * 1000 * 1000;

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
  return record && record.files ? { form: ADAPTER, ...record, dir: editionDir(edition) } : null;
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

// A source is { edition, form, files: { name: sha256 }, origin } plus where to read the files: `folder`, or `urlOf` with the
// `token` that opens them when they are not public.

const filesIn = dir => fs.readdir(dir, { withFileTypes: true })
  .then(entries => entries.filter(entry => entry.isFile()).map(entry => entry.name), () => []);

// The form of the edition in a folder, told by the files in it.
function formOf(there) {
  if (there.includes(CONFIG_FILE)) return ADAPTER;
  if (there.includes(MODEL_CONFIG)) return MERGED_4BIT;
  return there.some(isGguf) ? GGUF : ADAPTER;
}

const folderForm = async folder => formOf(await filesIn(path.resolve(folder)));

// Of an adapter's folder only the adapter is taken, of one with a GGUF file only that; of a merged model every file of a plain kind,
// because the server reads the tokenizer and the chat template from there as well.
async function folderSource(folder) {
  const dir = path.resolve(folder);
  const there = await filesIn(dir);
  const form = formOf(there);
  const missing = NEEDED[form].filter(name => !there.includes(name));
  if (missing.length) throw modelError('MODEL_ADAPTER_INCOMPLETE', 'models.error.adapterIncomplete', dir, missing.join(', '));
  const names = form === ADAPTER ? NEEDED[ADAPTER] : there.filter(name => FILE_NAME.test(name) && PLAIN.test(name) && (form !== GGUF || isGguf(name))).sort();
  if (form === GGUF && names.length > 1) throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.ggufMany', dir);
  await fittingRank(form, dir, names);
  const files = {};
  for (const name of names) files[name] = await sha256File(path.join(dir, name));
  const edition = crypto.createHash('sha256')
    .update(names.map(name => `${files[name]}  ${name}\n`).join('')).digest('hex').slice(0, 12);
  return { edition, form, files, folder: dir, origin: { type: 'folder', path: dir } };
}

// The published release the catalog names, in the form this computer runs, or null while it names none. A release is a
// repository, the commit (never a branch or a tag, which can move to other files) and the sha256 of each file; anything less is
// refused. The adapter lies at the top of the repository, the merged model in a folder of its own.
function releaseSource(release, form = ADAPTER) {
  const { repository, commit, files: adapterFiles = {}, merged4bit = {}, gguf = {} } = release || {};
  if (!repository && !commit && Object.keys(adapterFiles).length === 0) return null;
  const files = { [ADAPTER]: adapterFiles, [MERGED_4BIT]: merged4bit, [GGUF]: gguf }[form];
  const names = Object.keys(files);
  const complete = REPOSITORY.test(repository || '') && /^[0-9a-f]{40}$/.test(commit || '')
    && NEEDED[form].every(name => names.includes(name)) && (form !== GGUF || (names.length === 1 && isGguf(names[0])))
    && names.every(name => FILE_NAME.test(name) && PLAIN.test(name) && SHA256.test(files[name]));
  if (!complete) throw modelError('MODEL_RELEASE_INVALID', 'models.error.releaseInvalid');
  return {
    edition: commit,
    form,
    files,
    // Also from a mirror: the sha256 decides whether a file is used.
    urlOf: name => `${hubUrl()}/${repository}/resolve/${commit}/${FOLDER[form]}${name}`,
    origin: { type: 'release', repository, commit },
  };
}

// The edition of a subscription, from the file that came with it: the same description of a release as the catalog has one of, for
// a repository that only the token of the subscription opens. The file comes on another way than the model, so whoever changes
// the repository changes nothing here: another commit or other bytes are not what the file names.
async function subscriptionSource(file, form) {
  const { release } = await fs.readJson(path.resolve(file)).catch(() => null) || {};
  const source = releaseSource(release, form);
  if (!source) throw modelError('MODEL_SUBSCRIPTION_FILE', 'models.error.subscriptionFile', file);
  const token = readToken();
  if (!token) throw modelError('MODEL_SUBSCRIPTION_TOKEN', 'models.error.subscriptionToken', source.origin.repository);
  return { ...source, token, origin: { ...source.origin, type: 'subscription' } };
}

// Refuses files that are not of the Contexa model, and answers the rank the server makes room for (none for a merged model).
async function fittingRank(form, dir, names) {
  for (const name of names.filter(item => item.endsWith('.safetensors'))) await checkTensors(path.join(dir, name));
  if (form === GGUF) {
    await checkGguf(path.join(dir, names[0]), dir);
    return null;
  }
  const config = await fs.readJson(path.join(dir, form === ADAPTER ? CONFIG_FILE : MODEL_CONFIG)).catch(() => null);
  if (form === MERGED_4BIT) {
    checkMerged(config || {}, dir);
    return null;
  }
  if (!config) throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.adapterUnreadable', CONFIG_FILE);
  return adapterRank(config);
}

// Refuses a file that has the name of the safetensors format and something else in it: 8 bytes with the length of the header, the
// header as JSON, and after it exactly the bytes the header tells of.
async function checkTensors(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const first = Buffer.alloc(8);
    const length = (await handle.read(first, 0, 8, 0)).bytesRead === 8 ? Number(first.readBigUInt64LE()) : Infinity;
    if (length <= LARGEST_HEADER && length + 8 <= size) {
      const header = Buffer.alloc(length);
      await handle.read(header, 0, length, 8);
      const tensors = Object.entries(JSON.parse(header.toString('utf8'))).filter(([name]) => name !== '__metadata__');
      const end = Math.max(0, ...tensors.map(([, tensor]) => tensor.data_offsets[1]));
      if (tensors.length && end === size - 8 - length) return;
    }
  } catch {
    // What cannot be read as the format is refused below.
  } finally {
    await handle.close();
  }
  throw modelError('MODEL_FILE_NOT_TENSORS', 'models.error.notTensors', path.basename(file));
}

// The same for a GGUF file, which names these numbers after the kind of model.
async function checkGguf(file, dir) {
  const { baseModel, baseShape } = catalog.adapter;
  const values = await ggufValues(file) || {};
  const kind = values['general.architecture'];
  if (kind !== baseShape.model_type || values[`${kind}.embedding_length`] !== baseShape.hidden_size
      || values[`${kind}.block_count`] !== baseShape.num_hidden_layers) {
    throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.mergedBase', dir, baseModel);
  }
}

// A merged model does not name the model it was made from, so it is told by its shape. One that is not in 4 bits does not fit
// the graphics card it is for.
function checkMerged(config, dir) {
  const { baseModel, baseShape } = catalog.adapter;
  if (!Object.entries(baseShape).every(([key, value]) => config[key] === value)) {
    throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.mergedBase', dir, baseModel);
  }
  const groups = Object.values((config.quantization_config && config.quantization_config.config_groups) || {});
  if (!groups.length || !groups.every(group => group.weights && group.weights.num_bits === 4)) {
    throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.mergedNot4Bit', dir);
  }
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
      else await download(source.urlOf(name), target, source.token);
      const sha256 = await sha256File(target);
      if (sha256 !== expected) throw modelError('MODEL_HASH_MISMATCH', 'models.error.hashMismatch', name, expected, sha256);
      files[name] = { sha256, bytes: (await fs.stat(target)).size };
    }
    const record = {
      schemaVersion: 1,
      model: DEDICATED_MODEL,
      edition: source.edition,
      form: source.form,
      origin: source.origin,
      baseModel: catalog.adapter.baseModel,
      baseRevision: catalog.adapter.baseRevision,
      rank: await fittingRank(source.form, staging, Object.keys(files)),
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
  ADAPTER,
  GGUF,
  MERGED_4BIT,
  activeModel,
  changedFiles,
  checkTensors,
  editionDir,
  folderForm,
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
  subscriptionSource,
};
