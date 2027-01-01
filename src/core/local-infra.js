'use strict';

// Local services shared by every project on this computer.
//
// One PostgreSQL (with pgvector); when a project uses Ollama and no Ollama is running already,
// one Ollama container; and when Contexa provides the sign-in, a local mail inbox (Mailpit) that
// receives the one-time sign-in codes, so the second sign-in step works without a mail server.
// Each project gets a database of its own inside that PostgreSQL, so two projects never share
// Contexa data, and models are downloaded once.
//
// The services live in the Docker Compose project "contexa-local", defined in
// <Contexa home>/local/docker-compose.yml, and only bind to 127.0.0.1. Ports are picked from
// free ones, so an existing PostgreSQL or Ollama on the default ports is left alone. State
// (ports, registered projects) is kept next to the compose file in state.json.

const crypto = require('crypto');
const fs = require('fs-extra');
const http = require('http');
const net = require('net');
const nodeFs = require('fs');
const path = require('path');
const {
  composeKind, dockerCompose, dockerTry, dockerWork, imageBytes, isDockerCliInstalled, isDockerDaemonRunning,
} = require('./docker');
const { AGENTS_SUFFIX } = require('./injector/config');
const { processIsRunning } = require('./manifest');
const { modelFileOf, serveFile } = require('./ollama');
const { osContexaHome } = require('./project');
const { replaceFile } = require('./replace-file');
const { adapter: adapterBase, tiers } = require('./model-catalog.json');

const COMPOSE_PROJECT = 'contexa-local';
const POSTGRES_CONTAINER = 'contexa-local-postgres';
const OLLAMA_CONTAINER = 'contexa-local-ollama';
const OLLAMA_CPU_CONTAINER = 'contexa-local-ollama-cpu';
const VLLM_CONTAINER = 'contexa-local-vllm';
const MAIL_CONTAINER = 'contexa-local-mail';
const CONTAINERS = [POSTGRES_CONTAINER, OLLAMA_CONTAINER, OLLAMA_CPU_CONTAINER, VLLM_CONTAINER, MAIL_CONTAINER];
const OWNER_LABEL = 'io.ctxa.owner';
const OWNER_VALUE = 'contexa-cli';
const POSTGRES_IMAGE = 'pgvector/pgvector:pg16';
const OLLAMA_IMAGE = 'ollama/ollama:0.40.25';
const MAIL_IMAGE = 'axllent/mailpit:v1.33';
const DB_USER = 'contexa';
const DB_PASSWORD = 'contexa';
const range = (first, count) => Array.from({ length: count }, (_, index) => first + index);
const POSTGRES_PORTS = range(55432, 30);
const OLLAMA_PORTS = [11434, ...range(51434, 30)];
const OLLAMA_CPU_PORTS = range(52434, 30);
const VLLM_PORTS = range(18100, 30);
const MAIL_SMTP_PORTS = range(51025, 30);
const MAIL_UI_PORTS = range(58025, 30);
const NATIVE_OLLAMA_URL = 'http://127.0.0.1:11434';
// Where the model server sees the edition. The folder is named after it, so the server's own list tells which
// edition it runs, and another edition is another container configuration.
const MODEL_MOUNT = '/contexa/models';
// Where the model server and Ollama keep what they download. A bundle has the same folders below these two.
const VLLM_CACHE = '/root/.cache/huggingface';
const OLLAMA_HOME = '/root/.ollama';
// The first start downloads the server (10 GB) and the base model (8 GB).
const VLLM_UP_TIMEOUT_MS = 60 * 60 * 1000;
const VLLM_READY_TIMEOUT_MS = 60 * 60 * 1000;

// Test hook: CONTEXA_TEST_LOCAL_SERVICES=fake plans and "starts" the services without Docker,
// so the project-side behaviour (transactions, locks, reset) can be tested anywhere.
function fakeServices() {
  return process.env.CONTEXA_TEST_LOCAL_SERVICES === 'fake';
}

function localHome() {
  return path.join(osContexaHome(), 'local');
}

function statePath() {
  return path.join(localHome(), 'state.json');
}

function composePath() {
  return path.join(localHome(), 'docker-compose.yml');
}

async function loadState() {
  try {
    const state = JSON.parse(await fs.readFile(statePath(), 'utf8'));
    return { version: 1, postgres: null, ollama: null, mail: null, projects: {}, ...state };
  } catch {
    return { version: 1, postgres: null, ollama: null, mail: null, projects: {} };
  }
}

async function saveState(state) {
  await fs.ensureDir(localHome());
  const target = statePath();
  const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(state, null, 2) + '\n');
  await replaceFile(temporary, target);
}

const STATE_LOCK_WAIT_MS = 20 * 60 * 1000;

function stateLockPath() {
  return path.join(localHome(), '.lock');
}

// Every change to the shared state, and to the services it describes, happens under one lock for
// this computer: two contexa commands running at the same time (two projects, two terminals) wait
// for each other instead of losing each other's changes. A lock whose process has ended is taken
// over.
async function withStateLock(work) {
  const file = stateLockPath();
  const deadline = Date.now() + STATE_LOCK_WAIT_MS;
  const token = crypto.randomUUID();
  for (;;) {
    try {
      await fs.ensureDir(localHome());
      await fs.writeFile(file, JSON.stringify({ pid: process.pid, token }), { flag: 'wx' });
      break;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      const owner = await fs.readJson(file).catch(() => null);
      const age = await fs.stat(file).then(stat => Date.now() - stat.mtimeMs).catch(() => 0);
      // Unreadable for a moment while its owner writes it; only an old unreadable file is stale.
      const stale = owner ? !processIsRunning(Number(owner.pid)) : age > 10000;
      if (stale) {
        const aside = `${file}.stale-${token}`;
        await fs.rename(file, aside).then(() => fs.remove(aside)).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) {
        const busy = localError('LOCAL_STATE_BUSY', owner ? `PID ${owner.pid}` : file);
        busy.messageKey = 'local.error.stateBusy';
        busy.messageArgs = [owner ? owner.pid : '-'];
        throw busy;
      }
      await sleep(300);
    }
  }
  try {
    return await work();
  } finally {
    const owner = await fs.readJson(file).catch(() => null);
    if (owner && owner.token === token) await fs.remove(file).catch(() => {});
  }
}

// One key per project folder, however it was reached: through --dir, from inside the folder, or
// through a symbolic link (macOS keeps temporary folders behind /var -> /private/var). Without the
// real path, the same project could get a second database.
function canonicalProjectKey(projectDir) {
  let resolved = path.resolve(projectDir);
  try {
    resolved = (nodeFs.realpathSync.native || nodeFs.realpathSync)(resolved);
  } catch {
    // The folder is gone (a project removed by hand); its resolved path is the key it had.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// --- probes ---------------------------------------------------------------------------------

function portIsFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function firstFreePort(candidates, exclude = []) {
  for (const candidate of candidates) {
    if (!exclude.includes(candidate) && await portIsFree(candidate)) return candidate;
  }
  return null;
}

function httpGet(url, timeoutMs = 3000) {
  return new Promise(resolve => {
    const request = http.get(url, { timeout: timeoutMs }, response => {
      let data = '';
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, json });
      });
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => resolve({ status: 0, json: null }));
  });
}

async function ollamaModels(baseUrl) {
  const response = await httpGet(`${baseUrl}/api/tags`);
  if (response.status !== 200 || !response.json || !Array.isArray(response.json.models)) return null;
  return response.json.models.map(model => model.name);
}

// What the model server lists, each with its `id` and, for an adapter, `root`: the folder it was loaded from.
async function vllmModelCards(baseUrl) {
  const normalized = String(baseUrl || '').replace(/\/+$/, '');
  const endpoint = normalized.endsWith('/v1') ? `${normalized}/models` : `${normalized}/v1/models`;
  const response = await httpGet(endpoint);
  if (response.status !== 200 || !response.json || !Array.isArray(response.json.data)) return null;
  return response.json.data;
}

async function vllmModels(baseUrl) {
  const cards = await vllmModelCards(baseUrl);
  return cards && cards.map(card => card.id);
}

function hasModel(models, name) {
  const wanted = name.includes(':') ? name : `${name}:latest`;
  return models.some(model => model === name || model === wanted);
}

function containerState(name) {
  const result = dockerTry(['inspect', '--format', '{{json .}}', name], { stdio: 'pipe', timeout: 10000 });
  if (result.error || result.status !== 0) return { exists: false };
  try {
    const info = JSON.parse(result.stdout.toString());
    const labels = (info.Config && info.Config.Labels) || {};
    const health = info.State && info.State.Health ? info.State.Health.Status : null;
    return {
      exists: true,
      owned: labels[OWNER_LABEL] === OWNER_VALUE,
      running: !!(info.State && info.State.Running),
      image: (info.Config && info.Config.Image) || null,
      card: ((info.HostConfig && info.HostConfig.DeviceRequests) || []).length > 0,
      health,
      restarts: Number(info.RestartCount) || 0,
    };
  } catch {
    return { exists: true, owned: false, running: false, health: null };
  }
}

// The 127.0.0.1 host port a container publishes for one of its ports, also while it is stopped.
function containerHostPort(name, containerPort) {
  const result = dockerTry(['inspect', '--format', '{{json .HostConfig.PortBindings}}', name], { stdio: 'pipe', timeout: 10000 });
  if (result.error || result.status !== 0) return null;
  try {
    const bindings = JSON.parse(result.stdout.toString()) || {};
    const binding = (bindings[containerPort] || [])[0];
    const port = binding ? Number(binding.HostPort) : NaN;
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function dockerStatus() {
  const cli = isDockerCliInstalled();
  const daemon = cli && isDockerDaemonRunning();
  return { cli, daemon, compose: daemon ? composeKind() : null };
}

// --- plan -------------------------------------------------------------------------------------

// What has to happen for this project. Nothing is started here.
//   needOllama: the selected provider uses Ollama for chat or embeddings
//   decidesOn: where the model that decides uses the graphics hardware when Ollama runs it ('docker' or 'native', see
//     graphicsForDecisions), or null when Ollama only makes embeddings or the project keeps the Ollama it was set up with
//   needOllamaCpu: dedicated 8GB GPU tier isolates bge-m3 embeddings onto a CPU-only Ollama container
//   needVllm: dedicated/hybrid GPU tier runs local vLLM with the installed edition of the Contexa model
//   vllmTierSpec: tier specification from model-catalog.json when needVllm is true
//   vllmAdapter: the edition the server has to run, { edition, dir, form, rank }, with `agents` when it has an adapter of its own
//     for the requests of agents; `rewritten` when its files were damaged and are
//     put in place again, so a server that runs it already has to load it anew; `bundle` when it is installed without the
//     internet: images and models then come from that bundle
//   needPostgres: false when the project uses a PostgreSQL of its own (--db-url)
//   wantMail: Contexa provides the sign-in, so its one-time codes need a mailbox (best effort)
async function planLocalServices({
  needOllama,
  decidesOn = null,
  needOllamaCpu = false,
  needVllm = false,
  vllmTierSpec = null,
  vllmAdapter = null,
  needPostgres = true,
  wantMail = false,
}) {
  const state = await loadState();
  const bundle = (vllmAdapter && vllmAdapter.bundle) || null;
  // A model server set up from a bundle stays offline, also with another edition.
  const offline = Boolean(bundle || (state.vllm && state.vllm.offline));
  if (fakeServices()) {
    const plan = {
      docker: { cli: true, daemon: true },
      state,
      bundle,
      postgres: needPostgres ? { action: 'reuse', port: 55432 } : null,
      ollama: needOllama ? { action: 'reuse', mode: 'native', port: 11434, baseUrl: NATIVE_OLLAMA_URL } : null,
      mail: wantMail ? { action: 'reuse', smtpPort: 51025, uiPort: 58025 } : null,
      problems: [],
    };
    if (needVllm) {
      plan.vllm = {
        action: state.vllm ? vllmAction(state, { running: true }, vllmTierSpec, vllmAdapter, offline) : 'create',
        port: 18100,
        baseUrl: 'http://127.0.0.1:18100',
        tierSpec: vllmTierSpec,
        adapter: vllmAdapter,
        offline,
      };
    }
    if (needOllamaCpu) {
      plan.ollamaCpu = { action: 'reuse', mode: 'docker', port: 52434, baseUrl: 'http://127.0.0.1:52434' };
    }
    return plan;
  }
  const docker = dockerStatus();
  const plan = { docker, state, bundle, postgres: null, ollama: null, mail: null, problems: [] };
  const reserved = [];

  if (needPostgres) {
    const container = docker.daemon ? containerState(POSTGRES_CONTAINER) : { exists: false };
    const port = container.exists && container.owned
      ? (state.postgres && state.postgres.port) || containerHostPort(POSTGRES_CONTAINER, '5432/tcp') : null;
    if (container.exists && !container.owned) {
      plan.problems.push({ code: 'POSTGRES_CONTAINER_FOREIGN', args: [POSTGRES_CONTAINER] });
    } else if (port) {
      // Also when the state file is gone: the container Contexa created is taken over.
      plan.postgres = { action: container.running ? 'reuse' : 'start', port };
      reserved.push(port);
    } else if (!docker.cli) {
      plan.problems.push({ code: 'DOCKER_MISSING' });
    } else if (!docker.daemon) {
      plan.problems.push({ code: 'DOCKER_STOPPED' });
    } else if (!docker.compose) {
      plan.problems.push({ code: 'DOCKER_COMPOSE_MISSING' });
    } else {
      const port = await firstFreePort(POSTGRES_PORTS);
      if (!port) plan.problems.push({ code: 'NO_FREE_PORT', args: ['PostgreSQL'] });
      else { plan.postgres = { action: 'create', port }; reserved.push(port); }
    }
  }

  if (needOllama) {
    const running = await ollamaModels(NATIVE_OLLAMA_URL);
    // An Ollama of the user's own cannot download the model of a bundle, so it is used only when it has it already.
    const nativeModels = running && bundle && !hasModel(running, bundle.embeddingModel) ? null : running;
    const container = docker.daemon ? containerState(OLLAMA_CONTAINER) : { exists: false };
    const port = container.exists && container.owned
      ? (state.ollama && state.ollama.mode === 'docker' && state.ollama.port) || containerHostPort(OLLAMA_CONTAINER, '11434/tcp')
      : null;
    const card = decidesOn === 'docker';
    if (port && decidesOn !== 'native' && !(nativeModels && port === 11434 && !container.running)) {
      plan.ollama = {
        action: ollamaAction(container, card),
        mode: 'docker',
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        // The version stays the one its projects were set up with: another one can cut the same text into other tokens, and what is
        // embedded with it is then not found among what the database holds.
        image: container.image || OLLAMA_IMAGE,
        card: card || Boolean(container.card),
      };
    } else if (nativeModels) {
      plan.ollama = { action: 'reuse', mode: 'native', port: 11434, baseUrl: NATIVE_OLLAMA_URL };
    } else if (!docker.cli) {
      plan.problems.push({ code: 'OLLAMA_MISSING' });
    } else if (!docker.daemon) {
      plan.problems.push({ code: 'DOCKER_STOPPED' });
    } else if (decidesOn === 'native') {
      plan.problems.push({ code: 'OLLAMA_NOT_ON_CARD' });
    } else if (!docker.compose) {
      plan.problems.push({ code: 'DOCKER_COMPOSE_MISSING' });
    } else {
      const port = await firstFreePort(OLLAMA_PORTS, reserved);
      if (!port) plan.problems.push({ code: 'NO_FREE_PORT', args: ['Ollama'] });
      else {
        plan.ollama = { action: 'create', mode: 'docker', port, baseUrl: `http://127.0.0.1:${port}`, image: OLLAMA_IMAGE, card };
        reserved.push(port);
      }
    }
  }

  if (needOllamaCpu) {
    if (state.ollama && state.ollama.port) reserved.push(state.ollama.port);
    const container = docker.daemon ? containerState(OLLAMA_CPU_CONTAINER) : { exists: false };
    const port = container.exists && container.owned
      ? (state.ollamaCpu && state.ollamaCpu.port) || containerHostPort(OLLAMA_CPU_CONTAINER, '11434/tcp')
      : null;
    if (port) {
      plan.ollamaCpu = {
        action: container.running ? 'reuse' : 'start',
        mode: 'docker',
        port,
        baseUrl: `http://127.0.0.1:${port}`,
      };
      reserved.push(port);
    } else if (!docker.cli) {
      plan.problems.push({ code: 'DOCKER_MISSING' });
    } else if (!docker.daemon) {
      plan.problems.push({ code: 'DOCKER_STOPPED' });
    } else if (!docker.compose) {
      plan.problems.push({ code: 'DOCKER_COMPOSE_MISSING' });
    } else {
      const freePort = await firstFreePort(OLLAMA_CPU_PORTS, reserved);
      if (!freePort) plan.problems.push({ code: 'NO_FREE_PORT', args: ['Ollama CPU'] });
      else {
        plan.ollamaCpu = { action: 'create', mode: 'docker', port: freePort, baseUrl: `http://127.0.0.1:${freePort}` };
        reserved.push(freePort);
      }
    }
  }

  if (needVllm) {
    const container = docker.daemon ? containerState(VLLM_CONTAINER) : { exists: false };
    const port = container.exists && container.owned
      ? (state.vllm && state.vllm.port) || containerHostPort(VLLM_CONTAINER, '8000/tcp')
      : null;
    if (port) {
      plan.vllm = {
        action: vllmAction(state, container, vllmTierSpec, vllmAdapter, offline),
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        tierSpec: vllmTierSpec,
        adapter: vllmAdapter,
        offline,
      };
      reserved.push(port);
    } else if (!docker.cli) {
      plan.problems.push({ code: 'DOCKER_MISSING' });
    } else if (!docker.daemon) {
      plan.problems.push({ code: 'DOCKER_STOPPED' });
    } else if (!docker.compose) {
      plan.problems.push({ code: 'DOCKER_COMPOSE_MISSING' });
    } else {
      const freePort = await firstFreePort(VLLM_PORTS, reserved);
      if (!freePort) plan.problems.push({ code: 'NO_FREE_PORT', args: ['vLLM'] });
      else {
        plan.vllm = {
          action: 'create', port: freePort, baseUrl: `http://127.0.0.1:${freePort}`, tierSpec: vllmTierSpec, adapter: vllmAdapter,
          offline,
        };
        reserved.push(freePort);
      }
    }
  }

  if (wantMail && docker.daemon && docker.compose) {
    const container = containerState(MAIL_CONTAINER);
    const ports = container.exists && container.owned
      ? (state.mail || { smtpPort: containerHostPort(MAIL_CONTAINER, '1025/tcp'), uiPort: containerHostPort(MAIL_CONTAINER, '8025/tcp') })
      : null;
    if (ports && ports.smtpPort && ports.uiPort) {
      plan.mail = { action: container.running ? 'reuse' : 'start', smtpPort: ports.smtpPort, uiPort: ports.uiPort };
    } else if (!container.exists) {
      const smtpPort = await firstFreePort(MAIL_SMTP_PORTS, reserved);
      const uiPort = smtpPort && await firstFreePort(MAIL_UI_PORTS, [...reserved, smtpPort]);
      if (smtpPort && uiPort) plan.mail = { action: 'create', smtpPort, uiPort };
    }
  }
  return plan;
}

// An Ollama that is there is used as it is. One that was started without the graphics card is set up again with it when it is to run a
// model that decides; the models it has downloaded are in the volume and stay.
function ollamaAction(container, card) {
  if (!container.running) return 'start';
  return card && !container.card ? 'replace' : 'reuse';
}

// A running server is kept only when it runs this very edition the way this tier is served now; otherwise it is replaced.
function vllmAction(state, container, tierSpec, adapter, offline) {
  if (!container.running) return 'start';
  const now = state.vllm || {};
  const same = servedAs(now, tierSpec) && Boolean(now.offline) === offline && !(adapter && adapter.rewritten)
    && (now.adapter && now.adapter.edition) === (adapter && adapter.edition);
  return same ? 'reuse' : 'replace';
}

// Whether the recorded server has the tier, image and base model this version of the CLI gives that tier.
function servedAs(server, tierSpec) {
  if (!tierSpec) return false;
  const { tier, image, base } = vllmRecord({ tierSpec, adapter: server.adapter });
  return server.tier === tier && server.image === image && server.base === base;
}

// --- compose ----------------------------------------------------------------------------------

// A merged model in 4 bits (model-store.js): the server runs the edition's folder itself.
const isMerged = adapter => Boolean(adapter && adapter.form === 'merged-4bit');
// Two adapters that come with the 4-bit base model they are laid on.
const bringsBase = adapter => Boolean(adapter && adapter.form === 'adapters-4bit');

// How a tier is served: the catalog's base model, unless the tier has one of its own (the same model in another form). A merged
// model needs neither a base model nor what the official image leaves out, and neither do adapters that bring their own.
function modelServerSpec(tierSpec, adapter) {
  const spec = { ...adapterBase, ...tierSpec };
  if (!isMerged(adapter) && !bringsBase(adapter)) return spec;
  return {
    ...spec, baseModel: null, baseRevision: null, quantization: null, vllmPlugins: [],
    // Measured on a card of 8 GB, one request after another: an adapter laid on the model takes 5.25 s in this mode and 2.25 s
    // without it, and fits the card either way.
    ...(bringsBase(adapter) ? { enforceEager: false } : {}),
    approxDownloadGb: tierSpec.mergedDownloadGb || tierSpec.approxDownloadGb,
  };
}

// The images `contexa model install` starts on this tier, by the name they have in a bundle.
function serviceImages(spec) {
  return { 'model-server': vllmImage(spec), postgres: POSTGRES_IMAGE, ollama: OLLAMA_IMAGE, mail: MAIL_IMAGE };
}

// The official image as it is, or with the parts it leaves out (loading a model in 4 bits) added by a build of our own,
// whose name carries their versions.
function vllmImage(spec) {
  if (!spec.vllmPlugins.length) return spec.vllmImage;
  const versions = spec.vllmPlugins.map(plugin => plugin.replace(/^.*==/, '')).join('-');
  return `contexa-local-vllm:${spec.vllmImage.replace(/^.*:v?/, '')}-${versions}`;
}

// Every edition answers under both names, also one that judges all requests alike. A project that was set up with an edition that
// has an adapter of its own for agents asks for the second name, and it goes on working when that edition is taken back.
function vllmArguments(spec, adapter) {
  const names = [spec.l1ModelName, `${spec.l1ModelName}${AGENTS_SUFFIX}`];
  const edition = adapter && `${MODEL_MOUNT}/${adapter.edition}`;
  const args = isMerged(adapter) ? [`--model ${edition}`, `--served-model-name ${names.join(' ')}`]
    : bringsBase(adapter) ? [`--model ${edition}/base`]
      : [`--model ${spec.baseModel}`, `--revision ${spec.baseRevision}`];
  if (spec.quantization) args.push(`--quantization ${spec.quantization}`);
  // Only this format is read, whatever else lies beside it. A quantization the server makes itself has a loader of its own.
  else args.push('--load-format safetensors');
  if (adapter && !isMerged(adapter)) {
    // vLLM takes one of these as the largest rank it makes room for.
    const maxRank = [8, 16, 32, 64, 128, 256, 512].find(rank => rank >= adapter.rank);
    args.push('--enable-lora', '--max-loras 2', `--max-lora-rank ${maxRank}`,
      `--lora-modules ${names[0]}=${edition} ${names[1]}=${edition}${adapter.agents ? '/agents' : ''}`);
  }
  args.push(
    `--kv-cache-dtype ${spec.kvCacheDtype}`,
    `--gpu-memory-utilization ${spec.gpuMemoryUtilization}`,
    `--max-model-len ${spec.maxModelLen}`,
    `--max-num-seqs ${spec.maxNumSeqs}`,
    '--enable-prefix-caching',
    // The adapter is trained and scored on the Qwen3 chat template with thinking turned off.
    `--default-chat-template-kwargs '{"enable_thinking": false}'`,
    '--port 8000',
  );
  if (spec.enforceEager) args.push('--enforce-eager');
  return args;
}

// `standalone` is the older docker-compose (v1): it needs a version line and does not know `name`
// (the project name is passed with -p either way).
function renderCompose({
  postgresPort, ollamaPort, ollamaImage = OLLAMA_IMAGE, ollamaCard = false, ollamaCpuPort = null, vllm = null, mail, standalone = false,
}) {
  const label = `      ${OWNER_LABEL}: ${OWNER_VALUE}`;
  const offline = Boolean(vllm && vllm.offline);
  // Without the internet an image is here or it is an error; it is never looked for elsewhere.
  const image = name => (offline ? [`    image: ${name}`, '    pull_policy: never'] : [`    image: ${name}`]);
  const graphicsCard = [
    '    deploy:',
    '      resources:',
    '        reservations:',
    '          devices:',
    '            - driver: nvidia',
    '              count: 1',
    '              capabilities: [gpu]',
  ];
  const lines = [
    '# Local services for Contexa, managed by `contexa init` and `contexa reset`.',
    '# Shared by every project on this computer; each project has its own database.',
    standalone ? 'version: "3.8"' : `name: ${COMPOSE_PROJECT}`,
    '',
    'services:',
  ];
  if (postgresPort) {
    lines.push(
      '  postgres:',
      ...image(POSTGRES_IMAGE),
      `    container_name: ${POSTGRES_CONTAINER}`,
      '    labels:',
      label,
      '    environment:',
      `      POSTGRES_USER: ${DB_USER}`,
      `      POSTGRES_PASSWORD: ${DB_PASSWORD}`,
      '      POSTGRES_DB: contexa',
      '    ports:',
      `      - "127.0.0.1:${postgresPort}:5432"`,
      '    volumes:',
      '      - postgres-data:/var/lib/postgresql/data',
      '    healthcheck:',
      `      test: ["CMD-SHELL", "pg_isready -U ${DB_USER} -d contexa"]`,
      '      interval: 5s',
      '      timeout: 5s',
      '      retries: 30',
      '    restart: unless-stopped',
    );
  }
  if (ollamaPort) {
    lines.push(
      '  ollama:',
      ...image(ollamaImage),
      `    container_name: ${OLLAMA_CONTAINER}`,
      '    labels:',
      label,
      '    environment:',
      '      OLLAMA_KEEP_ALIVE: 30m',
      '      OLLAMA_MAX_LOADED_MODELS: "2"',
      '      OLLAMA_NUM_PARALLEL: "1"',
      '    ports:',
      `      - "127.0.0.1:${ollamaPort}:11434"`,
      '    volumes:',
      `      - ollama-data:${OLLAMA_HOME}`,
      ...(ollamaCard ? graphicsCard : []),
      '    restart: unless-stopped',
    );
  }
  if (ollamaCpuPort) {
    lines.push(
      '  ollama-cpu:',
      ...image(OLLAMA_IMAGE),
      `    container_name: ${OLLAMA_CPU_CONTAINER}`,
      '    labels:',
      label,
      '    environment:',
      '      CUDA_VISIBLE_DEVICES: ""',
      '      OLLAMA_KEEP_ALIVE: 30m',
      '      OLLAMA_MAX_LOADED_MODELS: "2"',
      '      OLLAMA_NUM_PARALLEL: "1"',
      '    ports:',
      `      - "127.0.0.1:${ollamaCpuPort}:11434"`,
      '    volumes:',
      `      - ollama-cpu-data:${OLLAMA_HOME}`,
      '    mem_limit: 4g',
      '    restart: unless-stopped',
    );
  }
  if (vllm && vllm.port) {
    // A server of which only the port is known (its state file is gone) is described well enough to be taken down.
    const spec = modelServerSpec(vllm.tierSpec || tiers[vllm.tier] || tiers.vllm_gpu_8g, vllm.adapter);
    lines.push('  vllm:', ...image(vllmImage(spec)));
    if (offline) {
      // The base model is read from the server's own cache at the same commit, and the server reports nothing to its makers.
      lines.push('    environment:', '      HF_HUB_OFFLINE: "1"', '      VLLM_NO_USAGE_STATS: "1"');
    } else if (spec.vllmPlugins.length) {
      const packages = spec.vllmPlugins.join(' ');
      lines.push(
        '    build:',
        '      context: .',
        '      dockerfile_inline: |',
        `        FROM ${spec.vllmImage}`,
        `        RUN uv pip install --system --no-deps ${packages} || pip install --no-deps ${packages}`,
      );
    }
    lines.push(
      `    container_name: ${VLLM_CONTAINER}`,
      '    labels:',
      label,
      '    ipc: host',
      '    ports:',
      `      - "127.0.0.1:${vllm.port}:8000"`,
      '    volumes:',
      `      - hf-cache:${VLLM_CACHE}`,
    );
    if (vllm.adapter) {
      lines.push(
        '      - type: bind',
        // Compose reads "$" as the start of a variable.
        `        source: ${JSON.stringify(vllm.adapter.dir.replace(/\$/g, '$$$$'))}`,
        `        target: ${MODEL_MOUNT}/${vllm.adapter.edition}`,
        '        read_only: true',
        '        bind:',
        '          create_host_path: false',
      );
    }
    lines.push(
      `    command: ${JSON.stringify(vllmArguments(spec, vllm.adapter).join(' '))}`,
      ...graphicsCard,
      '    mem_limit: 10g',
      '    restart: unless-stopped',
    );
  }
  if (mail) {
    lines.push(
      '  mail:',
      ...image(MAIL_IMAGE),
      `    container_name: ${MAIL_CONTAINER}`,
      '    labels:',
      label,
      '    ports:',
      `      - "127.0.0.1:${mail.smtpPort}:1025"`,
      `      - "127.0.0.1:${mail.uiPort}:8025"`,
      '    restart: unless-stopped',
    );
  }
  const volumes = [];
  if (postgresPort) volumes.push('postgres-data');
  if (ollamaPort) volumes.push('ollama-data');
  if (ollamaCpuPort) volumes.push('ollama-cpu-data');
  if (vllm && vllm.port) volumes.push('hf-cache');
  if (volumes.length) {
    lines.push('', 'volumes:');
    for (const volume of volumes) lines.push(`  ${volume}:`, '    labels:', `      ${OWNER_LABEL}: ${OWNER_VALUE}`);
  }
  lines.push('');
  return lines.join('\n');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function localError(code, detail) {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}

async function waitForPostgres(timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = containerState(POSTGRES_CONTAINER);
    if (state.running && state.health === 'healthy') return;
    await sleep(2000);
  }
  throw localError('POSTGRES_NOT_READY', `${POSTGRES_CONTAINER} did not become healthy`);
}

async function waitForHttp(url, accept, timeoutMs, code) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (accept(await httpGet(url))) return;
    await sleep(2000);
  }
  throw localError(code, `${url} did not answer`);
}

// The first start of the model server downloads for a long time, so this waits long; a server that keeps ending is given up
// at once, with the last lines it wrote.
async function waitForVllm(baseUrl) {
  const deadline = Date.now() + VLLM_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await vllmModelCards(baseUrl)) return;
    if (containerState(VLLM_CONTAINER).restarts >= 2) break;
    await sleep(2000);
  }
  const log = dockerTry(['logs', '--tail', '8', VLLM_CONTAINER], { stdio: 'pipe', timeout: 10000 });
  const error = localError('VLLM_NOT_READY', `${baseUrl} did not answer`);
  error.messageKey = 'local.error.modelServer';
  error.messageArgs = [baseUrl];
  error.detail = `${log.stdout || ''}${log.stderr || ''}`.trim();
  throw error;
}

function composeUp(services, options, timeout) {
  runCompose(['up', '-d', ...options], services, timeout);
}

function runCompose(command, services, timeout) {
  if (services.length === 0) return;
  const result = dockerCompose(['-p', COMPOSE_PROJECT, ...command, ...services], {
    cwd: localHome(),
    stdio: 'pipe',
    timeout,
    // The progress of a large image is many lines.
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message
      : (result.stderr || '').toString().trim().split(/\r?\n/).slice(-3).join(' ');
    throw localError('LOCAL_SERVICES_START_FAILED', detail);
  }
}

// Brings in what a bundle carries before anything is started from it: the images that are not here yet, then the base model and
// the embedding model into the volumes their servers read. A volume is written through its container, so the containers that are
// not there yet are created first, without being started.
function importBundle({ dir, images }, { vllm, ollama, ollamaCpu }) {
  for (const [name, image] of Object.entries(images)) {
    if (imageBytes(image) === null) dockerWork(['load', '-i', path.join(dir, 'images', `${name}.tar`)]);
  }
  const server = Boolean(vllm && vllm.action !== 'reuse');
  const embedding = ollamaCpu ? { service: 'ollama-cpu', container: OLLAMA_CPU_CONTAINER, action: ollamaCpu.action }
    : ollama && ollama.mode === 'docker' ? { service: 'ollama', container: OLLAMA_CONTAINER, action: ollama.action } : null;
  const missing = [server && 'vllm', embedding && embedding.action !== 'reuse' && embedding.service].filter(Boolean);
  runCompose(['create'], missing, 5 * 60 * 1000);
  // "/." copies what is in the folder, not the folder.
  const base = path.join(dir, 'base');
  if (server && nodeFs.existsSync(base)) dockerWork(['cp', `${base}${path.sep}.`, `${VLLM_CONTAINER}:${VLLM_CACHE}`]);
  if (embedding) dockerWork(['cp', `${path.join(dir, 'embedding')}${path.sep}.`, `${embedding.container}:${OLLAMA_HOME}`]);
}

function vllmRecord({ port, tierSpec, adapter, offline }) {
  const spec = modelServerSpec(tierSpec, adapter);
  return {
    port,
    image: vllmImage(spec),
    base: spec.baseModel ? `${spec.baseModel}@${spec.baseRevision}` : null,
    tier: tierSpec.id,
    adapter: adapter ? {
      edition: adapter.edition, dir: adapter.dir, form: adapter.form, rank: adapter.rank,
      ...(adapter.agents ? { agents: true } : {}),
    } : null,
    offline: Boolean(offline),
  };
}

// Puts the model server back to what the state said before a change that failed: the edition it ran, or no server.
async function restoreVllm(before) {
  if (before) {
    const baseUrl = `http://127.0.0.1:${before.port}`;
    await startLocalServices({
      vllm: {
        action: 'replace', port: before.port, baseUrl, tierSpec: tiers[before.tier], adapter: before.adapter, offline: before.offline,
      },
    });
    return;
  }
  await withStateLock(async () => {
    const state = await loadState();
    if (!fakeServices() && containerState(VLLM_CONTAINER).owned) {
      const removed = dockerTry(['rm', '-f', VLLM_CONTAINER], { stdio: 'pipe', timeout: 60000 });
      if (removed.error || removed.status !== 0) {
        throw localError('LOCAL_SERVICES_REMOVE_FAILED', removed.error ? removed.error.message : removed.stderr.toString().trim());
      }
    }
    state.vllm = null;
    await saveState(state);
  });
}

// Starts what the plan needs and records it. Returns the effective endpoints.
async function startLocalServices(plan) {
  return withStateLock(() => startLocalServicesLocked(plan));
}

async function startLocalServicesLocked(plan) {
  // Read again under the lock: another contexa command may have changed the state since the plan
  // was made, and only the services this plan starts are written into it.
  const state = await loadState();
  if (fakeServices()) {
    if (plan.bundle) importBundle(plan.bundle, plan);
    if (plan.postgres) state.postgres = { port: plan.postgres.port, image: POSTGRES_IMAGE };
    if (plan.ollamaCpu) state.ollamaCpu = { mode: 'docker', port: plan.ollamaCpu.port, image: OLLAMA_IMAGE };
    if (plan.vllm) state.vllm = vllmRecord(plan.vllm);
    if (plan.mail) state.mail = { smtpPort: plan.mail.smtpPort, uiPort: plan.mail.uiPort, image: MAIL_IMAGE };
    await saveState(state);
    const endpoints = {
      postgresPort: plan.postgres ? plan.postgres.port : null,
      ollamaBaseUrl: plan.ollama ? plan.ollama.baseUrl : null,
      mail: plan.mail ? { smtpPort: plan.mail.smtpPort, uiUrl: `http://127.0.0.1:${plan.mail.uiPort}` } : null,
    };
    if (plan.ollamaCpu) endpoints.ollamaCpuBaseUrl = plan.ollamaCpu.baseUrl;
    if (plan.vllm) endpoints.vllmBaseUrl = plan.vllm.baseUrl;
    return endpoints;
  }
  const postgresPort = plan.postgres ? plan.postgres.port
    : (state.postgres && state.postgres.port) || null;
  const ollama = [plan.ollama, state.ollama].find(one => one && one.mode === 'docker') || { port: null };
  const ollamaCpuPort = plan.ollamaCpu ? plan.ollamaCpu.port
    : (state.ollamaCpu && state.ollamaCpu.port) || null;
  const vllm = plan.vllm || (state.vllm && state.vllm.port ? state.vllm : null);
  const mail = plan.mail ? { smtpPort: plan.mail.smtpPort, uiPort: plan.mail.uiPort } : state.mail;
  const services = [];
  if (plan.postgres && plan.postgres.action !== 'reuse') services.push('postgres');
  if (plan.ollama && plan.ollama.mode === 'docker' && plan.ollama.action !== 'reuse') services.push('ollama');
  if (plan.ollamaCpu && plan.ollamaCpu.action !== 'reuse') services.push('ollama-cpu');
  const startsVllm = Boolean(plan.vllm && plan.vllm.action !== 'reuse');
  if (plan.mail && plan.mail.action !== 'reuse') services.push('mail');
  // The compose file is (re)written whenever services change or it is missing (services taken
  // over after the state was lost), so `contexa reset --services` can always take them down.
  if (services.length || startsVllm || !await fs.pathExists(composePath())) {
    await fs.ensureDir(localHome());
    await fs.writeFile(composePath(), renderCompose({
      postgresPort, ollamaPort: ollama.port, ollamaImage: ollama.image, ollamaCard: ollama.card, ollamaCpuPort, vllm, mail,
      standalone: composeKind() === 'standalone',
    }));
  }
  if (plan.bundle) importBundle(plan.bundle, plan);
  composeUp(services, [], 15 * 60 * 1000);
  if (startsVllm) {
    // Recreated also when only the files of the same edition were put in place again: a server reads them once, at its start.
    composeUp(['vllm'], plan.vllm.action === 'replace' ? ['--force-recreate'] : [], VLLM_UP_TIMEOUT_MS);
  }
  if (plan.postgres) {
    await waitForPostgres();
    state.postgres = { port: plan.postgres.port, image: POSTGRES_IMAGE };
  }
  if (plan.ollama) {
    await waitForHttp(`${plan.ollama.baseUrl}/api/tags`, response => response.status === 200, 120000, 'OLLAMA_NOT_READY');
    const { mode, port, image = null, card = false } = plan.ollama;
    state.ollama = { mode, port, image, card };
  }
  if (plan.ollamaCpu) {
    await waitForHttp(`${plan.ollamaCpu.baseUrl}/api/tags`, response => response.status === 200, 120000, 'OLLAMA_NOT_READY');
    state.ollamaCpu = { mode: 'docker', port: plan.ollamaCpu.port, image: OLLAMA_IMAGE };
  }
  if (plan.vllm) {
    await waitForVllm(plan.vllm.baseUrl);
    state.vllm = vllmRecord(plan.vllm);
  }
  if (plan.mail) {
    await waitForHttp(`http://127.0.0.1:${plan.mail.uiPort}/`, response => response.status > 0, 60000, 'MAIL_NOT_READY');
    state.mail = { smtpPort: plan.mail.smtpPort, uiPort: plan.mail.uiPort, image: MAIL_IMAGE };
  }
  await saveState(state);
  const endpoints = {
    postgresPort: plan.postgres ? plan.postgres.port : null,
    ollamaBaseUrl: plan.ollama ? plan.ollama.baseUrl : null,
    mail: plan.mail ? { smtpPort: plan.mail.smtpPort, uiUrl: `http://127.0.0.1:${plan.mail.uiPort}` } : null,
  };
  if (plan.ollamaCpu) endpoints.ollamaCpuBaseUrl = plan.ollamaCpu.baseUrl;
  if (plan.vllm) endpoints.vllmBaseUrl = plan.vllm.baseUrl;
  return endpoints;
}

function psql(database, sql) {
  return dockerTry(['exec', POSTGRES_CONTAINER, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', DB_USER,
    '-d', database, '-tAc', sql], { stdio: 'pipe', timeout: 60000 });
}

// A database name of the project's own. A name another project uses, or a database left behind
// by a project that was reset, is never handed to a different project; the path-derived suffix
// is stable, so the same project gets the same database back when it is set up again.
function databaseNameFor(projectName, projectDir, state, existingDatabases = new Set()) {
  const base = `contexa_${String(projectName || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'app'}`
    .slice(0, 50);
  const key = canonicalProjectKey(projectDir);
  const existing = state.projects[key];
  if (existing && existing.database) return existing.database;
  const taken = new Set(Object.values(state.projects).map(item => item.database));
  if (!taken.has(base) && !existingDatabases.has(base)) return base;
  const suffix = crypto.createHash('sha256').update(key).digest('hex').slice(0, 6);
  return `${base}_${suffix}`;
}

function existingDatabaseNames() {
  const result = psql('contexa', "SELECT datname FROM pg_database WHERE datname LIKE 'contexa\\_%'");
  if (result.error || result.status !== 0) return new Set();
  return new Set(result.stdout.toString().split(/\r?\n/).map(name => name.trim()).filter(Boolean));
}

// Creates the project's database (with the vector extension) if it does not exist yet. Under the
// lock, so two projects set up at the same time never pick the same new database.
async function ensureProjectDatabase(projectDir, projectName) {
  return withStateLock(() => ensureProjectDatabaseLocked(projectDir, projectName));
}

async function ensureProjectDatabaseLocked(projectDir, projectName) {
  const state = await loadState();
  const database = databaseNameFor(projectName, projectDir, state, fakeServices() ? new Set() : existingDatabaseNames());
  if (!/^[a-z0-9_]+$/.test(database)) throw localError('INVALID_DATABASE_NAME', database);
  if (fakeServices()) {
    return {
      database,
      created: true,
      url: `jdbc:postgresql://127.0.0.1:${state.postgres ? state.postgres.port : 55432}/${database}`,
      username: DB_USER,
      password: DB_PASSWORD,
    };
  }
  const exists = psql('contexa', `SELECT 1 FROM pg_database WHERE datname = '${database}'`);
  if (exists.error || exists.status !== 0) {
    throw localError('DATABASE_CHECK_FAILED', (exists.stderr || '').toString().trim());
  }
  let created = false;
  if (exists.stdout.toString().trim() !== '1') {
    const create = psql('contexa', `CREATE DATABASE ${database}`);
    if (create.error || create.status !== 0) {
      throw localError('DATABASE_CREATE_FAILED', (create.stderr || '').toString().trim());
    }
    created = true;
  }
  const extension = psql(database, 'CREATE EXTENSION IF NOT EXISTS vector');
  if (extension.error || extension.status !== 0) {
    throw localError('DATABASE_EXTENSION_FAILED', (extension.stderr || '').toString().trim());
  }
  return {
    database,
    created,
    url: `jdbc:postgresql://127.0.0.1:${state.postgres.port}/${database}`,
    username: DB_USER,
    password: DB_PASSWORD,
  };
}

async function registerProject(projectDir, details) {
  await withStateLock(async () => {
    const state = await loadState();
    state.projects[canonicalProjectKey(projectDir)] = {
      path: path.resolve(projectDir),
      ...details,
      registeredAt: new Date().toISOString(),
    };
    await saveState(state);
  });
}

async function unregisterProject(projectDir) {
  if (!await fs.pathExists(statePath())) return { removed: null, remaining: [] };
  return withStateLock(async () => {
    const state = await loadState();
    const key = canonicalProjectKey(projectDir);
    const removed = state.projects[key] || null;
    delete state.projects[key];
    if (await fs.pathExists(statePath())) await saveState(state);
    return { removed, remaining: Object.values(state.projects) };
  });
}

// Removes the containers and their data. Compose only touches what it created, and only
// containers carrying the Contexa label are reported as removed.
async function removeLocalServices() {
  const result = await withStateLock(removeLocalServicesLocked);
  // Only if still empty: a contexa command waiting for the lock has put its own lock there.
  await fs.rmdir(localHome()).catch(() => {});
  return result;
}

async function removeLocalServicesLocked() {
  if (fakeServices()) {
    const state = await loadState();
    const removed = [
      state.postgres && POSTGRES_CONTAINER,
      state.ollama && state.ollama.mode === 'docker' && OLLAMA_CONTAINER,
      state.ollamaCpu && OLLAMA_CPU_CONTAINER,
      state.vllm && VLLM_CONTAINER,
      state.mail && MAIL_CONTAINER,
    ].filter(Boolean);
    await removeLocalHomeKeepingLock();
    return { removed };
  }
  const ownedNow = () => CONTAINERS.filter(name => {
    const container = containerState(name);
    return container.exists && container.owned;
  });
  const owned = ownedNow();
  if (owned.length > 0) {
    // Describe exactly the containers that are there (the compose file may be missing or older)
    // so `down -v` removes them together with their volumes.
    await fs.ensureDir(localHome());
    const state = await loadState();
    const postgresPort = owned.includes(POSTGRES_CONTAINER)
      ? (state.postgres && state.postgres.port) || containerHostPort(POSTGRES_CONTAINER, '5432/tcp') : null;
    const ollamaPort = owned.includes(OLLAMA_CONTAINER)
      ? (state.ollama && state.ollama.mode === 'docker' && state.ollama.port) || containerHostPort(OLLAMA_CONTAINER, '11434/tcp') : null;
    const ollamaCpuPort = owned.includes(OLLAMA_CPU_CONTAINER)
      ? (state.ollamaCpu && state.ollamaCpu.port) || containerHostPort(OLLAMA_CPU_CONTAINER, '11434/tcp') : null;
    const vllmPort = owned.includes(VLLM_CONTAINER)
      ? (state.vllm && state.vllm.port) || containerHostPort(VLLM_CONTAINER, '8000/tcp') : null;
    const vllm = vllmPort ? { port: vllmPort } : null;
    const mail = owned.includes(MAIL_CONTAINER)
      ? state.mail || { smtpPort: containerHostPort(MAIL_CONTAINER, '1025/tcp'), uiPort: containerHostPort(MAIL_CONTAINER, '8025/tcp') } : null;
    await fs.writeFile(composePath(), renderCompose({
      postgresPort, ollamaPort, ollamaCpuPort, vllm, mail, standalone: composeKind() === 'standalone',
    }));
    const down = dockerCompose(['-p', COMPOSE_PROJECT, 'down', '-v', '--remove-orphans', '--timeout', '10'], {
      cwd: localHome(),
      stdio: 'pipe',
      timeout: 5 * 60 * 1000,
    });
    if (down.error || down.status !== 0) {
      throw localError('LOCAL_SERVICES_REMOVE_FAILED',
        down.error ? down.error.message : (down.stderr || '').toString().trim());
    }
    const left = ownedNow();
    if (left.length > 0) throw localError('LOCAL_SERVICES_REMOVE_FAILED', `still present: ${left.join(', ')}`);
  }
  await removeLocalHomeKeepingLock();
  return { removed: owned };
}

// Everything in the local folder except the lock, which goes when it is released; the folder
// itself is left empty rather than pulled from under a command waiting for the lock.
async function removeLocalHomeKeepingLock() {
  if (!await fs.pathExists(localHome())) return;
  for (const entry of await fs.readdir(localHome())) {
    if (entry !== path.basename(stateLockPath())) await fs.remove(path.join(localHome(), entry));
  }
}

// The Ollama this computer uses, by the record of the local services.
const ollamaUrlOf = state => (state.ollama && state.ollama.port ? `http://127.0.0.1:${state.ollama.port}` : NATIVE_OLLAMA_URL);

// An edition for a computer without a graphics card is one GGUF file: Ollama is made to run it under `model`.
async function runModelFile(baseUrl, model, { dir, files }) {
  if (fakeServices()) return;
  const [[name, { sha256 }]] = Object.entries(files);
  await serveFile(baseUrl, model, path.join(dir, name), sha256);
}

// Whether Ollama runs the GGUF file of an edition as `model`: { reached, runs }.
async function runsModelFile(baseUrl, model, { files }) {
  try {
    return { reached: true, runs: await modelFileOf(baseUrl, model) === Object.values(files)[0].sha256 };
  } catch {
    return { reached: false, runs: false };
  }
}

// Ollama models: which of the wanted ones are missing.
async function missingModels(baseUrl, models) {
  if (fakeServices()) return [];
  const present = await ollamaModels(baseUrl);
  if (!present) return models;
  return models.filter(model => !hasModel(present, model));
}

module.exports = {
  COMPOSE_PROJECT,
  POSTGRES_CONTAINER,
  OLLAMA_CONTAINER,
  OLLAMA_CPU_CONTAINER,
  VLLM_CONTAINER,
  MAIL_CONTAINER,
  POSTGRES_IMAGE,
  DB_USER,
  DB_PASSWORD,
  NATIVE_OLLAMA_URL,
  localHome,
  statePath,
  composePath,
  loadState,
  planLocalServices,
  startLocalServices,
  restoreVllm,
  ensureProjectDatabase,
  registerProject,
  unregisterProject,
  removeLocalServices,
  missingModels,
  ollamaModels,
  vllmModelCards,
  vllmModels,
  MODEL_MOUNT,
  OLLAMA_HOME,
  hasModel,
  containerState,
  dockerStatus,
  portIsFree,
  renderCompose,
  modelServerSpec,
  ollamaUrlOf,
  ollamaAction,
  runModelFile,
  runsModelFile,
  serviceImages,
  servedAs,
  databaseNameFor,
  canonicalProjectKey,
};
