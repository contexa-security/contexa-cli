'use strict';

// The editions of the Contexa model on this computer.
//
//   <Contexa home>/models/contexa-l1/<edition>/   the files of the edition, model.json
//   <Contexa home>/models/contexa-l1/active.json  which edition the model server runs, and the one before it
//
// An edition has one of two forms. An adapter is what Contexa trained: the server loads it onto the public base model, which it
// downloads itself at a pinned commit. A merged model has the adapter in it and was made 4 bits beforehand: a graphics card of
// 8 GB runs it as it is, without the base model. A GGUF file is the same merged model for Ollama, on a computer without such a
// card. An edition can have a second adapter beside its own, in `agents/`, which judges the requests of AI agents. A card of
// 8 GB then gets the base model made 4 bits beforehand, in `base/`, and both adapters laid on it.
// An edition is named after what is in it: the commit of a published release, or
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
// Two adapters and the 4-bit base model they are laid on.
const ADAPTERS_4BIT = 'adapters-4bit';
const MODEL_CONFIG = 'config.json';
// The folders of an edition beside its top: the adapter for the requests of agents, and the 4-bit base model.
const AGENTS = 'agents/';
const BASE = 'base/';
// What an edition of each form cannot do without.
const ADAPTER_FILES = [CONFIG_FILE, 'adapter_model.safetensors'];
const WHOLE_MODEL = [MODEL_CONFIG, 'model.safetensors', 'tokenizer.json', 'tokenizer_config.json'];
const within = (folder, names) => names.map(name => `${folder}${name}`);
const NEEDED = {
  [ADAPTER]: ADAPTER_FILES,
  [MERGED_4BIT]: WHOLE_MODEL,
  [GGUF]: [],
  [ADAPTERS_4BIT]: [...ADAPTER_FILES, ...within(AGENTS, ADAPTER_FILES), ...within(BASE, WHOLE_MODEL)],
};
// Where the files of a form lie in a published repository.
const FOLDER = { [ADAPTER]: '', [MERGED_4BIT]: `${MERGED_4BIT}/`, [GGUF]: `${GGUF}/`, [ADAPTERS_4BIT]: '' };
const isGguf = name => name.endsWith('.gguf');
const FILE_NAME = /^(?:(?:agents|base)\/)?\w[\w.-]*$/;
const EDITION = /^(?:[0-9a-f]{12}|[0-9a-f]{40})$/;
const SHA256 = /^[0-9a-f]{64}$/;
// The kinds of files a model is made of. None of them can run code when it is read; Python's own format (pickle: .bin, .pt, .pkl and
// others) can, so a file of any other kind is not taken into an edition and does not reach the model server.
const PLAIN = /\.(?:safetensors|gguf|json|jinja|txt)$/;
const WEIGHTS = /\.(?:safetensors|gguf)$/;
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

// Whether the edition has an adapter of its own for the requests of agents.
const forAgents = files => Boolean(files[`${AGENTS}${CONFIG_FILE}`]);

// --- what is installed ------------------------------------------------------------------------

const isEditionName = value => EDITION.test(value || '');

// `since`: when the edition in use was last changed, by the clock of this computer. A file written before it was noted has the time
// it was written at.
async function modelState() {
  const file = path.join(storeDir(), 'active.json');
  const state = await fs.readJson(file).catch(() => ({}));
  const written = state.since || await fs.stat(file).then(stat => stat.mtime.toISOString(), () => null);
  const edition = value => (isEditionName(value) ? value : null);
  return { current: edition(state.current), previous: edition(state.previous), since: written };
}

async function setModelState({ current, previous, since }) {
  const file = path.join(storeDir(), 'active.json');
  const temporary = `${file}.${process.pid}.tmp`;
  const before = await modelState();
  // The same edition put in place again is no change of the one in use.
  const changed = since || (current === before.current && before.since) || new Date().toISOString();
  await fs.outputFile(temporary, JSON.stringify({ current, previous, since: changed }, null, 2) + '\n');
  await fs.move(temporary, file, { overwrite: true });
}

// The record of an installed edition with its folder, or null.
async function readEdition(edition) {
  if (!edition) return null;
  const record = await fs.readJson(path.join(editionDir(edition), 'model.json')).catch(() => null);
  return record && record.files ? { form: ADAPTER, ...record, agents: forAgents(record.files), dir: editionDir(edition) } : null;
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

const filesIn = async dir => {
  const names = folder => fs.readdir(path.join(dir, folder), { withFileTypes: true })
    .then(entries => entries.filter(entry => entry.isFile()).map(entry => `${folder}${entry.name}`), () => []);
  return [...await names(''), ...await names(AGENTS), ...await names(BASE)];
};

// The form of the edition in a folder, told by the files in it.
function formOf(there) {
  if (there.includes(`${BASE}${MODEL_CONFIG}`)) return ADAPTERS_4BIT;
  if (there.includes(CONFIG_FILE)) return ADAPTER;
  if (there.includes(MODEL_CONFIG)) return MERGED_4BIT;
  return there.some(isGguf) ? GGUF : ADAPTER;
}

const folderForm = async folder => formOf(await filesIn(path.resolve(folder)));

// The files of an edition among those of its folder. Of an adapter's folder only the adapter is taken, with the one for the
// requests of agents when it is there; of one with a GGUF file only that; of a merged model, and of a base model that comes with
// the adapters, every file of a plain kind, because the server reads the tokenizer and the chat template from there as well.
function editionFiles(form, there) {
  const plain = there.filter(name => FILE_NAME.test(name) && PLAIN.test(name));
  if (form === GGUF) return plain.filter(name => isGguf(name) && !name.includes('/'));
  if (form === MERGED_4BIT) return plain.filter(name => !name.includes('/'));
  const agents = there.some(name => name.startsWith(AGENTS)) ? within(AGENTS, ADAPTER_FILES) : [];
  return [...ADAPTER_FILES, ...agents, ...(form === ADAPTERS_4BIT ? plain.filter(name => name.startsWith(BASE)) : [])];
}

async function folderSource(folder) {
  const dir = path.resolve(folder);
  const there = await filesIn(dir);
  const form = formOf(there);
  const names = editionFiles(form, there).sort();
  const missing = [...new Set([...NEEDED[form], ...names])].filter(name => !there.includes(name));
  if (missing.length) throw modelError('MODEL_ADAPTER_INCOMPLETE', 'models.error.adapterIncomplete', dir, missing.join(', '));
  if (form === GGUF && names.length > 1) throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.ggufMany', dir);
  await fittingRank(form, dir, names);
  const files = {};
  for (const name of names) files[name] = await sha256File(path.join(dir, name));
  const edition = crypto.createHash('sha256')
    .update(names.map(name => `${files[name]}  ${name}\n`).join('')).digest('hex').slice(0, 12);
  return { edition, form, files, folder: dir, origin: { type: 'folder', path: dir } };
}

const inFolder = (folder, listed) => Object.fromEntries(Object.entries(listed).map(([name, sha256]) => [`${folder}${name}`, sha256]));

// What an edition of a release is made of in this form: { name: sha256 }.
function releasedFiles({ files = {}, merged4bit = {}, gguf = {}, agents = {}, base4bit = {} }, form) {
  const adapters = { ...files, ...inFolder(AGENTS, agents) };
  return { [ADAPTER]: adapters, [MERGED_4BIT]: merged4bit, [GGUF]: gguf, [ADAPTERS_4BIT]: { ...adapters, ...inFolder(BASE, base4bit) } }[form];
}

// The published release the catalog names, in the form this computer runs, or null while it names none. A release is a
// repository, the commit (never a branch or a tag, which can move to other files) and the sha256 of each file; anything less is
// refused. The adapter lies at the top of the repository, the merged model in a folder of its own, and so do the adapter for the
// requests of agents and the 4-bit base model of a release that has them (`agents`, `base4bit`).
function releaseSource(release, wantedForm = ADAPTER) {
  const { repository, commit, files: adapterFiles = {}, merged4bit = {}, agents = {}, base4bit = {} } = release || {};
  if (!repository && !commit && Object.keys(adapterFiles).length === 0) return null;
  // Two adapters cannot be merged into one model: a card that runs a merged model gets them with the base model made small.
  const form = wantedForm === MERGED_4BIT && Object.keys(base4bit).length && !Object.keys(merged4bit).length ? ADAPTERS_4BIT : wantedForm;
  const files = releasedFiles(release, form);
  const names = Object.keys(files);
  const wanted = [...NEEDED[form], ...(form === ADAPTER && Object.keys(agents).length ? within(AGENTS, ADAPTER_FILES) : [])];
  const complete = REPOSITORY.test(repository || '') && /^[0-9a-f]{40}$/.test(commit || '')
    && wanted.every(name => names.includes(name)) && (form !== GGUF || (names.length === 1 && isGguf(names[0])))
    && names.every(name => FILE_NAME.test(name) && PLAIN.test(name) && SHA256.test(files[name]));
  if (!complete) throw modelError('MODEL_RELEASE_INVALID', 'models.error.releaseInvalid');
  return {
    edition: commit,
    form,
    files,
    // The oldest Contexa that can use the edition, where its release names one.
    minimumContexa: release.minimumContexa || null,
    // Also from a mirror: the sha256 decides whether a file is used.
    urlOf: name => `${hubUrl()}/${repository}/resolve/${commit}/${FOLDER[form]}${name}`,
    origin: { type: 'release', repository, commit },
  };
}

// --- the editions this version of the command knows ------------------------------------------------

// An edition that is given on request (`onRequest` in the catalog): its page is for everybody and its files for the accounts that
// were let in. Which repository, which commit and which bytes is written in this program, which is signed, and nowhere a mail or a
// file from somebody could say otherwise.
function requestedSource(name, form) {
  const release = catalog.adapter.onRequest[name];
  const source = releaseSource(release, form);
  const token = readToken();
  if (!token) throw modelError('MODEL_ACCESS_SIGN_IN', 'models.error.accessSignIn', pageOf(release));
  return { ...source, token, origin: { ...source.origin, type: 'request' } };
}

const pageOf = ({ repository }) => `https://huggingface.co/${repository}`;

// What the catalog says of a commit Contexa released, with the name of its edition ('community' or 'enterprise'), or null for any
// other model.
function releaseOf(commit) {
  const { release, onRequest, earlier } = catalog.adapter;
  return [{ edition: 'community', ...release }, ...Object.entries(onRequest).map(([edition, item]) => ({ edition, ...item }))]
    .find(item => item.commit === commit) || (Object.hasOwn(earlier, commit || '') ? earlier[commit] : null);
}

function releasedAs(commit) {
  const known = releaseOf(commit);
  return known ? { edition: known.edition, version: known.version } : null;
}

// Whether these files are the ones Contexa released under that name; an edition without such a name claims nothing.
function isAsReleased({ edition, form, files }) {
  const release = releaseOf(edition);
  const listed = all => Object.entries(all).map(([name, sha256]) => `${sha256}  ${name}`).sort().join('\n');
  return !release || listed(releasedFiles(release, form)) === listed(files);
}

// Why Contexa took a release back ({ en, ko }), or null.
const withdrawn = commit => (Object.hasOwn(catalog.adapter.withdrawn, commit || '') ? catalog.adapter.withdrawn[commit] : null);

// The sha256 of the weights that are given on request only, of every version: a copy of them is known by these, wherever it lies
// and whatever its folder is called.
const weightsOnRequest = () => new Set([...Object.values(catalog.adapter.onRequest), ...Object.values(catalog.adapter.earlier).filter(release => release.edition !== 'community')]
  .flatMap(release => ['files', 'agents', 'base4bit', 'merged4bit', 'gguf'].flatMap(part => Object.entries(release[part] || {})))
  .filter(([name]) => WEIGHTS.test(name)).map(([, sha256]) => sha256));

// Refuses files that are not of the Contexa model, and answers the rank the server makes room for (none for a merged model).
async function fittingRank(form, dir, names) {
  for (const name of names.filter(item => item.endsWith('.safetensors'))) await checkTensors(path.join(dir, name));
  if (form === GGUF) {
    await checkGguf(path.join(dir, names[0]), dir);
    return null;
  }
  const described = name => fs.readJson(path.join(dir, name)).catch(() => null);
  if (form === MERGED_4BIT) {
    checkMerged(await described(MODEL_CONFIG) || {}, dir);
    return null;
  }
  if (form === ADAPTERS_4BIT) checkMerged(await described(`${BASE}${MODEL_CONFIG}`) || {}, path.join(dir, BASE));
  const ranks = [];
  for (const name of names.filter(item => path.posix.basename(item) === CONFIG_FILE)) {
    const config = await described(name);
    if (!config) throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.adapterUnreadable', name);
    ranks.push(adapterRank(config, name));
  }
  // The server makes room for the larger one.
  return Math.max(...ranks);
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
function adapterRank(config, name) {
  const base = config.base_model_name_or_path;
  if (base !== catalog.adapter.baseModel) {
    throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.adapterBase', base || '-', catalog.adapter.baseModel);
  }
  if (!Number.isInteger(config.r) || config.r < 1) {
    throw modelError('MODEL_ADAPTER_UNFIT', 'models.error.adapterUnreadable', name);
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
      await fs.ensureDir(path.dirname(target));
      if (source.folder) await fs.copyFile(path.join(source.folder, name), target);
      else await download(source.urlOf(name), target, source.token, source.origin.repository);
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
      ...(source.minimumContexa ? { minimumContexa: source.minimumContexa } : {}),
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
  ADAPTERS_4BIT,
  GGUF,
  MERGED_4BIT,
  activeModel,
  changedFiles,
  checkTensors,
  editionDir,
  folderForm,
  folderSource,
  isAsReleased,
  isEditionName,
  isPlaced,
  modelError,
  modelState,
  pageOf,
  placeEdition,
  readEdition,
  releaseOf,
  releaseSource,
  releasedAs,
  removeEdition,
  requestedSource,
  setModelState,
  sha256File,
  weightsOnRequest,
  withdrawn,
};
