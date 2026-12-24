'use strict';

// What the tests of `contexa model bundle`, `install --offline` and `publish` share: an adapter, servers of the test, and an
// environment in which neither the real Docker nor the real Hugging Face nor the developer's own token is reached.

const crypto = require('node:crypto');
const fs = require('fs-extra');
const http = require('node:http');
const path = require('node:path');

const { cliEnv, contexaHome, createGradleProject, createSandbox, runCli } = require('./harness');

const GPU_8G = {
  platform: 'win32', arch: 'x64', isAppleSilicon: false,
  hostRamGb: 64, dockerVmRamGb: 32, diskFreeGb: 100,
  nvidiaGpu: true, nvidiaGpuName: 'NVIDIA GeForce RTX 4060', nvidiaVramGb: 8,
  dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
};
const BASE_MODEL = 'Qwen/Qwen3-4B-Instruct-2507';
const NOWHERE = 'http://127.0.0.1:9';

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const gitBlob = data => crypto.createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');

function adapterFiles(seed, config = {}) {
  return {
    'adapter_config.json': Buffer.from(JSON.stringify({ peft_type: 'LORA', base_model_name_or_path: BASE_MODEL, r: 32, ...config })),
    'adapter_model.safetensors': Buffer.from(`weights of ${seed} `.repeat(200)),
  };
}

async function writeFiles(folder, files) {
  for (const [name, data] of Object.entries(files)) await fs.outputFile(path.join(folder, ...name.split('/')), data);
  return folder;
}

const adapterFolder = (sandbox, seed) => writeFiles(path.join(sandbox.root, `adapter-${seed}`), adapterFiles(seed));

const modelsHome = sandbox => path.join(contexaHome(sandbox), 'models', 'contexa-l1');
const active = sandbox => fs.readJson(path.join(modelsHome(sandbox), 'active.json'));

// A computer of its own: a home, a project and a fake Docker.
async function computer(t, name = 'model-app') {
  const sandbox = await createSandbox('ctxa-model-');
  t.after(() => fs.remove(sandbox.root));
  const docker = path.join(sandbox.root, 'docker');
  const project = await createGradleProject(sandbox.root, name);
  const env = (more = {}) => cliEnv(sandbox, {
    CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(GPU_8G),
    CONTEXA_TEST_DOCKER: path.join(__dirname, 'fake-docker.cjs'),
    FAKE_DOCKER_DIR: docker,
    HF_ENDPOINT: NOWHERE,
    HF_TOKEN: undefined, HUGGING_FACE_HUB_TOKEN: undefined, HF_TOKEN_PATH: undefined, HF_HOME: undefined, XDG_CACHE_HOME: undefined,
    OLLAMA_MODELS: undefined,
    ...more,
  });
  return {
    sandbox,
    project,
    docker,
    env,
    run: (args, more) => runCli(args, { env: env(more) }),
    calls: async () => (await fs.readFile(path.join(docker, 'calls.jsonl'), 'utf8').catch(() => ''))
      .split('\n').filter(Boolean).map(line => JSON.parse(line)),
    inContainer: (container, ...parts) => path.join(docker, 'containers', container, 'root', ...parts),
  };
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}

module.exports = {
  BASE_MODEL, GPU_8G, active, adapterFiles, adapterFolder, computer, gitBlob, listen, modelsHome, sha256, writeFiles,
};
