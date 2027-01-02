'use strict';

// A bundle: everything `contexa model install` downloads, as files in one folder, for a computer without the internet.
//
//   adapter/      the files of the installed edition
//   base/         the base model, in the folders of the cache the model server reads; not there for a merged model
//   embedding/    the embedding model, in the folders of Ollama's own store
//   images/       the Docker images of the services, one file each
//   bundle.json   what the bundle is for, and the sha256 and size of every other file
//
// bundle.json is there from the start, which marks the folder as one of these, and is finished last: a folder where the work was
// interrupted is not taken for a bundle, and the same command run again keeps the files that are right.

const crypto = require('crypto');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const releaseManifest = require('../../release-manifest.json');
const { t } = require('./i18n');
const { dockerWork, imageBytes } = require('./docker');
const { catalog, freeDiskGbFor } = require('./hardware-probe');
const { download, hubUrl, repositoryFiles } = require('./hugging-face');
const local = require('./local-infra');
const { modelError } = require('./model-error');
const store = require('./model-store');
const { pullOllamaModelWithProgress } = require('./ollama');

const KIND = 'contexa-model-bundle';
const LIST = 'bundle.json';
const PARTS = ['adapter', 'base', 'embedding', 'images'];
const GIB = 1024 ** 3;

// What this version of the CLI installs on a tier for an edition of that form. A bundle is for exactly this.
function contents(tierSpec, form = store.ADAPTER) {
  const spec = local.modelServerSpec(tierSpec, { form });
  return {
    tier: spec.id,
    form,
    baseModel: spec.baseModel,
    baseRevision: spec.baseRevision,
    embeddingModel: spec.embeddingModel,
    images: local.serviceImages(spec),
  };
}

const imageFile = name => `images/${name}.tar`;
const inBundle = (dir, name) => path.join(dir, ...name.split('/'));

// The files of the four folders by their name in the bundle.
async function filesOf(dir) {
  const names = [];
  async function visit(name) {
    const entries = await fs.readdir(inBundle(dir, name), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) await visit(`${name}/${entry.name}`);
      else names.push(`${name}/${entry.name}`);
    }
  }
  for (const part of PARTS) await visit(part);
  return names;
}

const sizeOf = file => fs.stat(file).then(stat => stat.size, () => null);

// Drawn at once: a docker command that follows holds this process until it is done.
function say(spinner, key, ...args) {
  spinner.text = t(key, ...args);
  if (spinner.isSpinning) spinner.render();
}

// --- making one -------------------------------------------------------------------------------

// The checksum of a file of the kind that is known for it: its sha256, or git's sha1 of it for a small file of a repository.
async function checksum(file, { sha256 }) {
  if (sha256) return store.sha256File(file);
  const data = await fs.readFile(file);
  return crypto.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

const holds = async (file, expected) =>
  await sizeOf(file) === expected.bytes && await checksum(file, expected) === (expected.sha256 || expected.blob);

// An empty folder, or one this command wrote before. A folder with files of somebody else stays as it is.
async function claimFolder(dir) {
  const stat = await fs.stat(dir).catch(() => null);
  const free = !stat || (stat.isDirectory() && (await fs.readdir(dir)).length === 0);
  const before = free ? null : await fs.readJson(path.join(dir, LIST)).catch(() => null);
  if (!free && !(before && before.kind === KIND)) {
    throw modelError('MODEL_BUNDLE_FOLDER_IN_USE', 'models.error.bundleFolder', dir);
  }
  await fs.outputJson(path.join(dir, LIST), { schemaVersion: 1, kind: KIND, finished: false });
}

// The base model as the model server's own cache keeps it, so the server finds it at the commit it is started with.
async function baseFiles({ baseModel, baseRevision }) {
  const folder = `base/hub/models--${baseModel.replace('/', '--')}/snapshots/${baseRevision}`;
  return (await repositoryFiles(baseModel, baseRevision)).map(file => ({
    ...file, name: `${folder}/${file.path}`, url: `${hubUrl()}/${baseModel}/resolve/${baseRevision}/${file.path}`,
  }));
}

// Ollama's store on this computer, to copy files out of: in Contexa's container, or in the user's own folder.
function ollamaStore(state, tierSpec) {
  const inDocker = tierSpec.embeddingCpuOnly ? { container: local.OLLAMA_CPU_CONTAINER, ...state.ollamaCpu }
    : state.ollama && state.ollama.mode === 'docker' ? { container: local.OLLAMA_CONTAINER, ...state.ollama } : null;
  if (inDocker) {
    return {
      port: inDocker.port,
      copy: async (name, target) => dockerWork(['cp', `${inDocker.container}:${local.OLLAMA_HOME}/models/${name}`, target]),
    };
  }
  const folders = [process.env.OLLAMA_MODELS, path.join(os.homedir(), '.ollama', 'models'), '/usr/share/ollama/.ollama/models'];
  return {
    port: Number(new URL(local.NATIVE_OLLAMA_URL).port),
    async copy(name, target) {
      for (const folder of folders.filter(Boolean)) {
        const file = path.join(folder, ...name.split('/'));
        if (await fs.pathExists(file)) return fs.copyFile(file, target);
      }
      throw modelError('MODEL_EMBEDDING_NOT_FOUND', 'models.error.embeddingNotFound', folders.filter(Boolean).join(', '));
    },
  };
}

// A model in Ollama's store is a manifest that names its parts, and each part under its sha256. Copies the manifest and answers
// its name in the bundle with the parts.
async function embeddingParts(dir, model, ollama, spinner) {
  const [name, tag = 'latest'] = model.split(':');
  const manifest = `manifests/registry.ollama.ai/${name.includes('/') ? name : `library/${name}`}/${tag}`;
  const listed = `embedding/models/${manifest}`;
  const target = inBundle(dir, listed);
  await fs.ensureDir(path.dirname(target));
  try {
    await ollama.copy(manifest, target);
  } catch {
    const text = t('init.step.model', model);
    try {
      await pullOllamaModelWithProgress(ollama.port, model, spinner, text);
    } catch (error) {
      throw modelError('MODEL_DOWNLOAD_FAILED', 'init.error.modelDownload', model, error.message);
    }
    await ollama.copy(manifest, target);
  }
  const { config, layers } = await fs.readJson(target);
  const parts = [config, ...layers].map(({ digest, size }) => {
    const sha256 = digest.replace(/^sha256:/, '');
    return { name: `embedding/models/blobs/sha256-${sha256}`, stored: `blobs/sha256-${sha256}`, sha256, bytes: size };
  });
  return { manifest: listed, parts };
}

// Gets one file into the bundle through `fetch(target)`, unless it is there and right; it has its name only when it is right.
async function take(dir, file, fetch) {
  const target = inBundle(dir, file.name);
  if (await holds(target, file)) return;
  await fs.ensureDir(path.dirname(target));
  const incoming = `${target}.part`;
  await fetch(incoming);
  if (!await holds(incoming, file)) {
    throw modelError('MODEL_HASH_MISMATCH', 'models.error.hashMismatch', path.posix.basename(file.name), file.sha256 || file.blob,
      await checksum(incoming, file));
  }
  await fs.move(incoming, target, { overwrite: true });
}

// Makes the bundle of an installed edition (`record`) for computers with the graphics card of this one. `state` is the record of
// the local services, `spinner` shows what is being done. Answers { files, bytes, sha256 }, the last of its list.
async function createBundle({ out, record, state, spinner }) {
  const tierSpec = catalog.tiers[state.vllm.tier];
  if (!tierSpec || !local.servedAs(state.vllm, tierSpec)) throw modelError('MODEL_SERVER_OUTDATED', 'models.error.serverOutdated');
  const wanted = contents(tierSpec, record.form);
  await claimFolder(out);

  say(spinner, 'models.step.bundleListing');
  const base = wanted.baseModel ? await baseFiles(wanted) : [];
  const imageSizes = Object.entries(wanted.images).map(([, image]) => {
    if (imageBytes(image) === null) {
      // The one image that is built on this computer cannot be downloaded.
      if (image.startsWith('contexa-local-')) throw modelError('MODEL_SERVER_OUTDATED', 'models.error.serverOutdated');
      say(spinner, 'models.step.bundleImage', image);
      dockerWork(['pull', image]);
    }
    return imageBytes(image) || 0;
  });
  const ollama = ollamaStore(state, tierSpec);
  const { manifest, parts: embedding } = await embeddingParts(out, wanted.embeddingModel, ollama, spinner);
  const adapter = Object.entries(record.files).map(([name, file]) => ({ ...file, name: `adapter/${name}`, stored: name }));

  const present = await Promise.all((await filesOf(out)).map(name => sizeOf(inBundle(out, name))));
  const total = values => values.reduce((sum, value) => sum + value, 0);
  const missing = total([...base, ...embedding, ...adapter].map(file => file.bytes)) + total(imageSizes) - total(present);
  const freeGb = freeDiskGbFor(out);
  if (freeGb !== null && missing / GIB > freeGb) {
    throw modelError('MODEL_BUNDLE_NO_SPACE', 'models.error.bundleSpace', out, Math.ceil(missing / GIB), freeGb);
  }

  for (const file of adapter) await take(out, file, target => fs.copyFile(path.join(record.dir, file.stored), target));
  for (const [index, file] of base.entries()) {
    say(spinner, 'models.step.bundleBase', file.path, index + 1, base.length);
    await take(out, file, target => download(file.url, target));
  }
  say(spinner, 'models.step.bundleEmbedding', wanted.embeddingModel);
  for (const file of embedding) await take(out, file, target => ollama.copy(file.stored, target));
  await fs.ensureDir(path.join(out, 'images'));
  for (const [name, image] of Object.entries(wanted.images)) {
    say(spinner, 'models.step.bundleImage', image);
    dockerWork(['save', '-o', inBundle(out, imageFile(name)), image]);
  }

  const known = new Map([...base, ...embedding, ...adapter].map(file => [file.name, file.sha256]));
  const ours = new Set([...known.keys(), manifest, ...Object.keys(wanted.images).map(imageFile)]);
  const files = {};
  for (const name of (await filesOf(out)).sort()) {
    const file = inBundle(out, name);
    // What an earlier run left for another version, or a download that was interrupted.
    if (!ours.has(name)) {
      await fs.remove(file);
      continue;
    }
    say(spinner, 'models.step.bundleHashing', name);
    files[name] = { sha256: known.get(name) || await store.sha256File(file), bytes: await sizeOf(file) };
  }
  const { repository, commit } = record.origin;
  const list = {
    schemaVersion: 1, kind: KIND, finished: true,
    cliVersion: releaseManifest.cliVersion, createdAt: new Date().toISOString(),
    edition: record.edition, origin: repository ? { repository, commit } : null,
    ...(record.minimumContexa ? { minimumContexa: record.minimumContexa } : {}),
    ...wanted, files,
  };
  await fs.writeFile(path.join(out, LIST), JSON.stringify(list, null, 2) + '\n');
  return {
    files: Object.keys(files).length,
    bytes: total(Object.values(files).map(file => file.bytes)),
    sha256: await store.sha256File(path.join(out, LIST)),
  };
}

// --- using one --------------------------------------------------------------------------------

// A finished bundle for a computer of this tier and this version of the CLI. Its files are not looked at yet.
async function openBundle(folder, tierSpec) {
  const dir = path.resolve(folder);
  const list = await fs.readJson(path.join(dir, LIST)).catch(() => null);
  if (!list || list.kind !== KIND || !list.finished || !list.files) throw modelError('MODEL_BUNDLE_UNFINISHED', 'models.error.bundleUnfinished', dir);
  const wanted = contents(tierSpec, list.form);
  if (list.tier !== wanted.tier && catalog.tiers[list.tier]) {
    throw modelError('MODEL_BUNDLE_OTHER_COMPUTER', 'models.error.bundleComputer', t(`models.tier.${list.tier}`), t(`models.tier.${wanted.tier}`));
  }
  if (!Object.entries(wanted).every(([key, value]) => JSON.stringify(list[key]) === JSON.stringify(value))) {
    throw modelError('MODEL_BUNDLE_OTHER_VERSION', 'models.error.bundleVersion', list.cliVersion, releaseManifest.cliVersion);
  }
  return { ...list, dir, sha256: await store.sha256File(path.join(dir, LIST)) };
}

// Compares every file with the list. A file that is different, missing or not in the list ends it: nothing of such a bundle is used.
async function checkBundle(bundle, spinner) {
  const there = await filesOf(bundle.dir);
  const wrong = [...there.filter(name => !bundle.files[name]), ...Object.keys(bundle.files).filter(name => !there.includes(name))];
  for (const name of there.filter(item => bundle.files[item])) {
    say(spinner, 'models.step.bundleChecking', name);
    if (!await holds(inBundle(bundle.dir, name), bundle.files[name])) wrong.push(name);
  }
  if (wrong.length) throw modelError('MODEL_BUNDLE_DAMAGED', 'models.error.bundleDamaged', wrong.join(', '));
}

// The bundle's edition as a source of model-store, under the edition name it had on the first computer. The list of a bundle is a
// file somebody carried here: it can name an edition of Contexa only when the files are those of that edition.
async function bundleSource(bundle) {
  const files = await store.folderSource(path.join(bundle.dir, 'adapter'));
  const edition = store.isEditionName(bundle.edition) ? bundle.edition : files.edition;
  const source = { ...files, edition, origin: { type: 'bundle', path: bundle.dir, ...bundle.origin } };
  if (!store.isAsReleased(source)) throw modelError('MODEL_BUNDLE_NOT_THE_RELEASE', 'models.error.bundleNotTheRelease', edition);
  return { ...source, minimumContexa: (store.releaseOf(edition) || bundle).minimumContexa || null };
}

module.exports = { bundleSource, checkBundle, createBundle, openBundle };
