'use strict';

// doctor and reset on a project set up with the dedicated sLLM (8GB GPU tier, fake local services):
// doctor compares the adapter with the models the vLLM server lists, and reset --services forgets
// the vLLM and CPU-only Ollama services the init started.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const http = require('node:http');
const {
  createSandbox, cliEnv, runCli, runCliSync, createGradleProject, pathWithoutDocker, localStatePath, placeModelEdition,
} = require('./harness');

const GPU_8G = {
  platform: 'win32', arch: 'x64', isAppleSilicon: false,
  hostRamGb: 64, dockerVmRamGb: 32, effectiveRamGb: 32, diskFreeGb: 100,
  nvidiaGpu: true, nvidiaGpuName: 'NVIDIA GeForce RTX 4060', nvidiaVramGb: 8,
  dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
};

// One local server that answers like vLLM (/v1/models) and like Ollama (/api/tags).
async function modelServer(vllmModels, ollamaModels) {
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/v1/models') {
      response.end(JSON.stringify({ object: 'list', data: vllmModels.map(id => ({ id, object: 'model' })) }));
    } else if (request.url === '/api/tags') {
      response.end(JSON.stringify({ models: ollamaModels.map(name => ({ name })) }));
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function dedicatedProject(t, prefix) {
  const sandbox = await createSandbox(prefix);
  t.after(() => fs.remove(sandbox.root));
  const project = await createGradleProject(sandbox.root, 'dedicated-app');
  await placeModelEdition(sandbox);
  const init = runCliSync(['init', '--yes', '--provider', 'dedicated', '--dir', project], {
    env: cliEnv(sandbox, { CONTEXA_TEST_HARDWARE_PROBE: JSON.stringify(GPU_8G) }),
  });
  assert.equal(init.code, 0, init.output);
  return { sandbox, project };
}

async function doctorAgainst(sandbox, project, server) {
  const env = cliEnv(sandbox);
  return runCli(['doctor', '--dir', project], {
    env: cliEnv(sandbox, {
      PATH: pathWithoutDocker(env),
      CONTEXA_DEDICATED_LLM_URL: server.url,
      CONTEXA_OLLAMA_EMBEDDING_BASE_URL: server.url,
    }),
  });
}

test('doctor on a dedicated project reports an adapter the vLLM server does not list', async t => {
  const { sandbox, project } = await dedicatedProject(t, 'ctxa-dedicated-doctor-');

  const baseOnly = await modelServer(['qwen3-4b'], ['bge-m3:latest']);
  t.after(baseOnly.close);
  const missing = await doctorAgainst(sandbox, project, baseOnly);
  assert.match(missing.stdout, /x Contexa Dedicated sLLM: model missing on server: contexa-l1/, missing.output);

  const served = await modelServer(['qwen3-4b', 'contexa-l1'], ['bge-m3:latest']);
  t.after(served.close);
  const ready = await doctorAgainst(sandbox, project, served);
  assert.match(ready.stdout, /v Contexa Dedicated sLLM: http:\/\/127\.0\.0\.1:\d+\/v1 \(qwen3-4b, contexa-l1\)/, ready.output);
  assert.match(ready.stdout, /v Ollama: http:\/\/127\.0\.0\.1:\d+ \(bge-m3\)/, ready.output);
});

test('reset --services on a dedicated project forgets the vLLM and CPU-only Ollama services init started', async t => {
  const { sandbox, project } = await dedicatedProject(t, 'ctxa-dedicated-reset-');
  const statePath = localStatePath(sandbox);
  const state = await fs.readJson(statePath);
  assert.ok(state.vllm && state.vllm.port, JSON.stringify(state));
  assert.ok(state.ollamaCpu && state.ollamaCpu.port, JSON.stringify(state));

  const reset = runCliSync(['reset', '--yes', '--services', '--dir', project], { env: cliEnv(sandbox) });
  assert.equal(reset.code, 0, reset.output);
  assert.equal(await fs.pathExists(statePath), false, 'the local services state is gone with the services');
});
