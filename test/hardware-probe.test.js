'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const path = require('node:path');
const yaml = require('js-yaml');

const {
  catalog,
  readHostRamGb,
  freeDiskGbFor,
  readEffectiveDiskFreeGb,
  evaluateDedicatedEligibility,
  graphicsForDecisions,
  probeHardware,
} = require('../src/core/hardware-probe');
const { buildContexaSettings, providerKey } = require('../src/core/injector/config');
const local = require('../src/core/local-infra');
const {
  COMPUTER_WITH_CARD,
  COMPUTER_WITHOUT_CARD,
  createSandbox,
  cliEnv,
  runCliSync,
  createGradleProject,
  placeModelEdition,
  snapshotDirectory,
} = require('./harness');

const DB = {
  url: 'jdbc:postgresql://127.0.0.1:55432/contexa_app',
  username: 'contexa',
  password: 'contexa',
};

test('evaluateDedicatedEligibility selects all 3 tiers and rejects insufficient hardware/disk', () => {
  const gpu16 = evaluateDedicatedEligibility({
    platform: 'linux', arch: 'x64', isAppleSilicon: false,
    hostRamGb: 32, dockerVmRamGb: 32, effectiveRamGb: 32, diskFreeGb: 40,
    nvidiaGpu: true, nvidiaGpuName: 'RTX 4090', nvidiaVramGb: 24,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
  });
  assert.equal(gpu16.eligible, true);
  assert.equal(gpu16.tier, 'vllm_gpu_16g');
  assert.equal(gpu16.tierSpec.quantization, null, 'a 16 GB card holds the base model as it is');
  assert.equal(gpu16.tierSpec.kvCacheDtype, 'auto');
  assert.equal(gpu16.tierSpec.embeddingCpuOnly, false);

  const gpu8 = evaluateDedicatedEligibility({
    platform: 'win32', arch: 'x64', isAppleSilicon: false,
    hostRamGb: 64, dockerVmRamGb: 32, effectiveRamGb: 32, diskFreeGb: 40,
    nvidiaGpu: true, nvidiaGpuName: 'RTX 4060', nvidiaVramGb: 8,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
  });
  assert.equal(gpu8.eligible, true);
  assert.equal(gpu8.tier, 'vllm_gpu_8g');
  assert.equal(gpu8.tierSpec.quantization, 'bitsandbytes');
  assert.equal(gpu8.tierSpec.kvCacheDtype, 'fp8');
  assert.equal(gpu8.tierSpec.embeddingCpuOnly, true);

  const littleDisk = evaluateDedicatedEligibility({
    platform: 'linux', arch: 'x64', isAppleSilicon: false,
    hostRamGb: 32, dockerVmRamGb: 32, effectiveRamGb: 32, diskFreeGb: 30,
    nvidiaGpu: true, nvidiaGpuName: 'RTX 4090', nvidiaVramGb: 24,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
  });
  assert.equal(littleDisk.eligible, false, 'the model server and its base model need more than 30 GB of disk');
  assert.match(littleDisk.summary, /disk 30GB$/, 'and the disk is named as the reason');

  const cardWithImage = {
    platform: 'win32', arch: 'x64', isAppleSilicon: false,
    hostRamGb: 64, dockerVmRamGb: 32, effectiveRamGb: 32, diskFreeGb: 22,
    nvidiaGpu: true, nvidiaGpuName: 'RTX 4060', nvidiaVramGb: 8,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true, modelServerImage: true,
  };
  assert.equal(evaluateDedicatedEligibility(cardWithImage).tier, 'vllm_gpu_8g', 'an image that is here needs no room again');
  assert.equal(evaluateDedicatedEligibility({ ...cardWithImage, modelServerImage: false }).eligible, false);

  const apple = evaluateDedicatedEligibility({
    platform: 'darwin', arch: 'arm64', isAppleSilicon: true,
    hostRamGb: 24, dockerVmRamGb: 8, effectiveRamGb: 8, diskFreeGb: 30,
    nvidiaGpu: false, nvidiaGpuName: null, nvidiaVramGb: 0,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: false,
  });
  assert.equal(apple.eligible, true);
  assert.equal(apple.tier, 'ollama_apple_silicon');
  assert.equal(apple.tierSpec.engine, 'ollama');

  const processorOnly = evaluateDedicatedEligibility(COMPUTER_WITHOUT_CARD);
  assert.equal(processorOnly.eligible, false, 'no amount of memory makes a processor fast enough');
  assert.equal(processorOnly.reasonCode, 'INSUFFICIENT_HARDWARE');

  const lowDisk = evaluateDedicatedEligibility({
    platform: 'linux', arch: 'x64', isAppleSilicon: false,
    hostRamGb: 64, dockerVmRamGb: 32, effectiveRamGb: 32, diskFreeGb: 4.2,
    nvidiaGpu: true, nvidiaGpuName: 'RTX 4090', nvidiaVramGb: 24,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
  });
  assert.equal(lowDisk.eligible, false);
  assert.equal(lowDisk.reasonCode, 'INSUFFICIENT_DISK');
});

test('a model that decides runs on an NVIDIA card or on Apple Silicon, in Docker only where a container reaches the card', () => {
  const mac = { ...COMPUTER_WITHOUT_CARD, platform: 'darwin', arch: 'arm64', isAppleSilicon: true, hostRamGb: 16 };
  assert.equal(graphicsForDecisions(COMPUTER_WITH_CARD), 'docker');
  assert.equal(graphicsForDecisions({ ...COMPUTER_WITH_CARD, dockerNvidiaRuntime: false }), 'native');
  assert.equal(graphicsForDecisions({ ...COMPUTER_WITH_CARD, nvidiaVramGb: 6 }), null);
  assert.equal(graphicsForDecisions(mac), 'native');
  assert.equal(graphicsForDecisions({ ...mac, hostRamGb: 8 }), null);
  assert.equal(graphicsForDecisions(COMPUTER_WITHOUT_CARD), null);
});

test('readHostRamGb reads Linux /proc/meminfo MemAvailable and freeDiskGbFor guards Node < 18.15', () => {
  const linuxRam = readHostRamGb('linux', () => 'MemTotal:       32768000 kB\nMemAvailable:   20971520 kB\n');
  assert.equal(linuxRam, 20);
  assert.equal(freeDiskGbFor('/tmp', null), null);
  const winFree = readEffectiveDiskFreeGb('E:\\projects\\app', 'win32', target => ({
    bavail: target.startsWith('C:') ? 8 * 1024 : 200 * 1024,
    bsize: 1024 * 1024,
  }));
  assert.equal(winFree, 8, 'Windows checks SystemDrive alongside project drive and takes the minimum');
});

test('buildContexaSettings generates isolated dedicated 8GB, hybrid, and Mac GGUF configs', () => {
  const dedicated8g = buildContexaSettings({
    database: DB,
    provider: 'dedicated',
    dedicatedBaseUrl: 'http://127.0.0.1:18100',
    dedicatedTierSpec: catalog.tiers.vllm_gpu_8g,
    ollamaEmbeddingBaseUrl: 'http://127.0.0.1:52434',
    embeddingModel: 'bge-m3',
    hostOwnsDatabase: false,
  });
  // Only keys the engine reads: the model server is reached through Spring AI's OpenAI connection.
  assert.equal(dedicated8g.spring.ai.openai['base-url'], '${CONTEXA_DEDICATED_LLM_URL:http://127.0.0.1:18100}/v1');
  assert.equal(dedicated8g.spring.ai.openai['api-key'], '${CONTEXA_DEDICATED_LLM_API_KEY:contexa-local}', 'no commercial API key');
  assert.equal(dedicated8g.spring.ai.openai.chat.options.model, 'contexa-l1');
  assert.equal(dedicated8g.contexa.llm.selection.chat.priority, 'openai');
  assert.equal(dedicated8g.contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.equal(dedicated8g.contexa.security.tiered.llm.layer2.model, 'contexa-l1', 'the catalog names no Layer 2 adapter');
  assert.equal(dedicated8g.contexa.llm['model-capabilities'].openai['max-completion-token-patterns'], 'contexa-.*', 'the seed goes');
  assert.equal(dedicated8g.contexa.security.tiered.layer1['open-ai-reasoning-effort'], '', 'thinking stays off');
  assert.equal(dedicated8g.contexa.security.tiered.layer2['open-ai-reasoning-effort'], '', 'thinking stays off');
  assert.deepEqual(dedicated8g.contexa.llm.gate.servers['contexa-model'], {
    'base-url': '${CONTEXA_DEDICATED_LLM_URL:http://127.0.0.1:18100}/v1', 'max-concurrent': 4, 'one-model-at-a-time': false,
  });
  assert.equal(dedicated8g.contexa.llm.mode, undefined);
  assert.equal(dedicated8g.contexa.llm.dedicated, undefined);
  assert.equal(dedicated8g.contexa.llm.embedding.ollama['dedicated-runtime-enabled'], true);
  assert.equal(dedicated8g.contexa.llm.embedding.ollama['base-url'], '${CONTEXA_OLLAMA_EMBEDDING_BASE_URL:http://127.0.0.1:52434}');
  assert.equal(dedicated8g.contexa.llm.embedding.ollama.model, 'bge-m3');
  assert.equal(dedicated8g.spring?.ai?.model, undefined, 'must not write global spring.ai.model.* overrides that disable host Anthropic/Ollama ChatModels');

  const hybrid = buildContexaSettings({
    database: DB,
    provider: 'hybrid',
    dedicatedBaseUrl: 'http://127.0.0.1:18100',
    dedicatedTierSpec: catalog.tiers.vllm_gpu_8g,
    ollamaEmbeddingBaseUrl: 'http://127.0.0.1:52434',
    embeddingModel: 'bge-m3',
    hostOwnsDatabase: false,
  });
  assert.equal(hybrid.contexa.llm.selection.chat.priority, 'openai');
  assert.equal(hybrid.contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.equal(hybrid.contexa.security.tiered.llm.layer2.model, '${CONTEXA_L2_MODEL:claude-sonnet-5-5}');
  assert.deepEqual(hybrid.contexa.llm.bindings.chat['second-pass'], {
    'bean-name': 'anthropicChatModel', provider: 'anthropic', 'model-id': '${CONTEXA_L2_MODEL:claude-sonnet-5-5}',
  });
  assert.equal(hybrid.spring.ai.anthropic['api-key'], '${ANTHROPIC_API_KEY:}');
  assert.deepEqual(providerKey('hybrid'), { property: 'spring.ai.anthropic.api-key', env: 'ANTHROPIC_API_KEY' });

  const macGguf = buildContexaSettings({
    database: DB,
    provider: 'dedicated',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    dedicatedTierSpec: catalog.tiers.ollama_apple_silicon,
    chatModel: 'contexa-l1',
    embeddingModel: 'bge-m3',
    hostOwnsDatabase: false,
  });
  assert.equal(macGguf.contexa.llm.chat.ollama.model, 'contexa-l1');
  assert.equal(macGguf.contexa.llm['model-capabilities'].ollama['context-length'], 16384);
  assert.equal(macGguf.contexa.llm['model-capabilities'].ollama['max-context-length'], 16384);
  assert.equal(macGguf.contexa.llm['model-capabilities'].ollama['disable-thinking-patterns'], 'qwen3.*,contexa-l.*');
  assert.equal(macGguf.contexa.security.zerotrust.protectable, undefined, 'how high-risk requests are held stays as Contexa has it');
});

test('renderCompose emits vLLM with the installed adapter, CPU-only Ollama (52434+, isolated ollama-cpu-data), and OLLAMA_MAX_LOADED_MODELS=2', () => {
  const adapter = { edition: 'a1a1a1a1a1a1', dir: 'C:\\Users\\a$b\\Contexa\\models\\contexa-l1\\a1a1a1a1a1a1', rank: 32 };
  const compose = yaml.load(local.renderCompose({
    postgresPort: 55432,
    ollamaPort: 51435,
    ollamaCpuPort: 52434,
    vllm: { port: 18100, tierSpec: catalog.tiers.vllm_gpu_8g, adapter },
    mail: { smtpPort: 51025, uiPort: 58025 },
  }));
  assert.equal(compose.services.ollama.environment.OLLAMA_MAX_LOADED_MODELS, '2');
  assert.equal(compose.services.ollama.environment.OLLAMA_NUM_PARALLEL, '1');
  assert.equal(compose.services['ollama-cpu'].container_name, local.OLLAMA_CPU_CONTAINER);
  assert.equal(compose.services['ollama-cpu'].environment.CUDA_VISIBLE_DEVICES, '');
  assert.deepEqual(compose.services['ollama-cpu'].ports, ['127.0.0.1:52434:11434']);
  assert.ok(compose.services['ollama-cpu'].volumes.includes('ollama-cpu-data:/root/.ollama'),
    'ollama-cpu must mount dedicated ollama-cpu-data volume instead of sharing GPU ollama-data');
  assert.ok(compose.volumes['ollama-cpu-data'], 'top-level volumes must declare ollama-cpu-data');
  assert.equal(compose.services.vllm.container_name, local.VLLM_CONTAINER);
  assert.equal(compose.services.vllm.environment, undefined, 'no other program may load another adapter into the server');
  assert.deepEqual(compose.services.vllm.ports, ['127.0.0.1:18100:8000']);
  const { command, build, image, volumes } = compose.services.vllm;
  assert.match(command, /^--model Qwen\/Qwen3-4B-Instruct-2507 --revision cdbee75f17c01a7cc42f958dc650907174af0554 --quantization bitsandbytes /);
  assert.match(command, /--enable-lora --max-loras 2 --max-lora-rank 32 --lora-modules contexa-l1=\/contexa\/models\/a1a1a1a1a1a1 contexa-l1-agents=\/contexa\/models\/a1a1a1a1a1a1 /);
  assert.match(command, /--kv-cache-dtype fp8 --gpu-memory-utilization 0\.8 --max-model-len 10240 --max-num-seqs 4 --enable-prefix-caching/);
  assert.match(command, /--enforce-eager$/);
  // The 4-bit parts are built into the image by Compose; the name carries the versions, so a new version is a new image.
  assert.equal(image, 'contexa-local-vllm:0.35.0-0.0.3-0.51.0');
  assert.match(build.dockerfile_inline, /^FROM vllm\/vllm-openai:v0\.35\.0\nRUN .*vllm-bnb-plugin==0\.0\.3 bitsandbytes==0\.51\.0/);
  assert.deepEqual(volumes, ['hf-cache:/root/.cache/huggingface', {
    type: 'bind', source: adapter.dir.split('$').join('$$'), target: '/contexa/models/a1a1a1a1a1a1', read_only: true,
    bind: { create_host_path: false },
  }], 'the adapter is mounted read-only, and a $ in the path is not read as a variable');
  assert.ok(compose.services.vllm.command.includes(`--default-chat-template-kwargs '{"enable_thinking": false}'`),
    'the adapters were trained and scored with thinking turned off, so the server turns it off too');
  assert.ok(compose.volumes['hf-cache']);

  const gpu16 = yaml.load(local.renderCompose({ vllm: { port: 18100, tierSpec: catalog.tiers.vllm_gpu_16g, adapter } })).services.vllm;
  assert.equal(gpu16.image, 'vllm/vllm-openai:v0.35.0', 'the official image, pinned');
  assert.equal(gpu16.build, undefined);
  assert.doesNotMatch(gpu16.command, /--quantization|--enforce-eager/);
  assert.match(gpu16.command, /--load-format safetensors/, 'no other format is read, whatever lies beside the files');
  assert.doesNotMatch(command, /--load-format/, 'the quantization made at the start brings its own loader');

  const unknown = yaml.load(local.renderCompose({ vllm: { port: 18100 } })).services.vllm;
  assert.equal(unknown.container_name, local.VLLM_CONTAINER, 'enough to take a server down whose state file is gone');
  assert.doesNotMatch(unknown.command, /lora/);
});

test('planLocalServices fakeServices isolates ollamaCpu onto 52434+', async () => {
  const prev = process.env.CONTEXA_TEST_LOCAL_SERVICES;
  process.env.CONTEXA_TEST_LOCAL_SERVICES = 'fake';
  try {
    const plan = await local.planLocalServices({
      needOllama: false,
      needOllamaCpu: true,
      needVllm: true,
      vllmTierSpec: catalog.tiers.vllm_gpu_8g,
      needPostgres: true,
    });
    assert.equal(plan.ollamaCpu.port, 52434);
    assert.equal(plan.ollamaCpu.baseUrl, 'http://127.0.0.1:52434');
    assert.equal(plan.vllm.port, 18100);
  } finally {
    if (prev === undefined) delete process.env.CONTEXA_TEST_LOCAL_SERVICES;
    else process.env.CONTEXA_TEST_LOCAL_SERVICES = prev;
  }
});

test('init --provider dedicated --yes refuses ineligible hardware with zero file mutations', async t => {
  const sandbox = await createSandbox('ctxa-hw-ineligible-');
  t.after(() => fs.remove(sandbox.root));
  const project = await createGradleProject(sandbox.root, 'low-spec-app');
  const before = await snapshotDirectory(project);
  const lowSpec = JSON.stringify({
    platform: 'win32', arch: 'x64', isAppleSilicon: false,
    hostRamGb: 8, dockerVmRamGb: 4, diskFreeGb: 50,
    nvidiaGpu: false, nvidiaVramGb: 0,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: false,
  });
  const res = runCliSync(['init', '--yes', '--provider', 'dedicated', '--dir', project], {
    env: cliEnv(sandbox, { CONTEXA_TEST_HARDWARE_PROBE: lowSpec }),
  });
  assert.notEqual(res.code, 0, 'ineligible hardware must exit non-zero');
  assert.match(res.output, /DEDICATED_HARDWARE_INELIGIBLE/);
  assert.deepEqual(await snapshotDirectory(project), before, 'zero files modified on hardware rejection');
});

test('init --provider dedicated --yes succeeds on 8GB GPU spec and writes dedicated vLLM + CPU bge-m3 config', async t => {
  const sandbox = await createSandbox('ctxa-hw-8g-');
  t.after(() => fs.remove(sandbox.root));
  const project = await createGradleProject(sandbox.root, 'gpu8g-app');
  await placeModelEdition(sandbox);
  const gpu8g = JSON.stringify({
    platform: 'win32', arch: 'x64', isAppleSilicon: false,
    hostRamGb: 64, dockerVmRamGb: 32, diskFreeGb: 100,
    nvidiaGpu: true, nvidiaGpuName: 'NVIDIA GeForce RTX 4060', nvidiaVramGb: 8,
    dockerCli: true, dockerDaemon: true, dockerComposeV2: true, dockerNvidiaRuntime: true,
  });
  const res = runCliSync(['init', '--yes', '--provider', 'dedicated', '--dir', project], {
    env: cliEnv(sandbox, { CONTEXA_TEST_HARDWARE_PROBE: gpu8g }),
  });
  assert.equal(res.code, 0, res.output);
  const cfg = yaml.load(await fs.readFile(path.join(project, 'src/main/resources/config/application.yml'), 'utf8'));
  assert.equal(cfg.contexa.security.tiered.llm.layer1.model, 'contexa-l1');
  assert.equal(cfg.spring.ai.openai['base-url'], '${CONTEXA_DEDICATED_LLM_URL:http://127.0.0.1:18100}/v1');
  assert.equal(cfg.contexa.llm.embedding.ollama['dedicated-runtime-enabled'], true);
  assert.equal(cfg.contexa.llm.embedding.ollama.model, 'bge-m3');
  const buildText = await fs.readFile(path.join(project, 'build.gradle'), 'utf8');
  assert.match(buildText, /spring-ai-starter-model-openai/);
  assert.match(buildText, /spring-ai-starter-model-ollama/);

  // Remote --llm-url bypasses local GPU requirement cleanly.
  const remoteProject = await createGradleProject(sandbox.root, 'remote-sllm-app');
  const lowSpec = JSON.stringify({
    platform: 'linux', arch: 'x64', hostRamGb: 4, diskFreeGb: 5,
    nvidiaGpu: false, nvidiaVramGb: 0, dockerCli: false, dockerDaemon: false,
  });
  const remoteRes = runCliSync([
    'init', '--yes', '--provider', 'dedicated', '--llm-url', 'http://gpu.internal:18100', '--dir', remoteProject,
  ], {
    env: cliEnv(sandbox, { CONTEXA_TEST_HARDWARE_PROBE: lowSpec }),
  });
  assert.equal(remoteRes.code, 0, remoteRes.output);
  const remoteCfg = yaml.load(await fs.readFile(path.join(remoteProject, 'src/main/resources/config/application.yml'), 'utf8'));
  assert.equal(remoteCfg.spring.ai.openai['base-url'], '${CONTEXA_DEDICATED_LLM_URL:http://gpu.internal:18100}/v1');
});

test('init --provider dedicated leaves an application that uses the OpenAI connection itself as it is', async t => {
  const sandbox = await createSandbox('ctxa-openai-in-use-');
  t.after(() => fs.remove(sandbox.root));
  const project = await createGradleProject(sandbox.root, 'openai-app');
  await fs.outputFile(path.join(project, 'src/main/resources/application.yml'), [
    'spring:', '  ai:', '    openai:', '      api-key: ${OPENAI_API_KEY}', '      chat:', '        options:',
    '          model: gpt-5.5', '',
  ].join('\n'));
  const before = await snapshotDirectory(project);
  const res = runCliSync([
    'init', '--yes', '--provider', 'dedicated', '--llm-url', 'http://gpu.internal:18100/v1/', '--dir', project,
  ], { env: cliEnv(sandbox) });
  assert.notEqual(res.code, 0, res.output);
  assert.match(res.output, /DEDICATED_OPENAI_IN_USE/);
  assert.deepEqual(await snapshotDirectory(project), before, 'zero files modified');
});

test('probeHardware returns valid structured host telemetry without crashing', () => {
  const hw = probeHardware({ ignoreTestHook: true, docker: { cli: false, daemon: false, composeV2: false, nvidiaRuntime: false, vmRamGb: null } });
  assert.equal(typeof hw.hostRamGb, 'number');
  assert.ok(hw.hostRamGb > 0);
  assert.equal(typeof hw.nvidiaGpu, 'boolean');
});
