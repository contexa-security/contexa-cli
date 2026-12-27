'use strict';

// 1-second pre-menu hardware probe and 3-tier eligibility gate for Contexa Dedicated sLLM.
// Keeps the existing single "AI model provider" prompt screen and never modifies any file when
// the host falls short of the recommended specification.

const { spawnSync } = require('child_process');
const nodeFs = require('fs');
const os = require('os');
const path = require('path');
const { composeKind, dockerTry, imageBytes, isDockerCliInstalled, isDockerDaemonRunning } = require('./docker');
const catalog = require('./model-catalog.json');

const GIB = 1024 ** 3;
const PROBE_TIMEOUT_MS = 2500;
const RECOMMENDED = 'NVIDIA GPU 8GB+ with Docker, RAM 12GB+, Disk 36GB+';

function roundGb(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 10) / 10 : 0;
}

// Linux reports MemAvailable in /proc/meminfo; macOS and Windows use os.totalmem().
function readHostRamGb(platform = process.platform, readFileSync = nodeFs.readFileSync, totalmem = os.totalmem) {
  if (platform === 'linux') {
    try {
      const text = readFileSync('/proc/meminfo', 'utf8');
      const avail = text.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      if (avail) return roundGb((Number(avail[1]) * 1024) / GIB);
      const total = text.match(/^MemTotal:\s+(\d+)\s+kB$/m);
      if (total) return roundGb((Number(total[1]) * 1024) / GIB);
    } catch { /* fall through to os.totalmem */ }
  }
  return roundGb(totalmem() / GIB);
}

// Guard Node 18.0-18.14 where fs.statfsSync did not exist yet (added in Node 18.15).
function freeDiskGbFor(targetPath, statfsSync = nodeFs.statfsSync) {
  if (typeof statfsSync !== 'function') return null;
  try {
    const stat = statfsSync(targetPath);
    const bytes = Number(stat.bavail) * Number(stat.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? roundGb(bytes / GIB) : null;
  } catch {
    return null;
  }
}

// On Windows, Docker volumes and HF/Ollama caches live on the system drive (usually C:\) even
// when the project lives on D:\ or E:\, so check both and take the smaller free space.
function readEffectiveDiskFreeGb(targetDir, platform = process.platform, statfsSync = nodeFs.statfsSync) {
  const dir = path.resolve(targetDir || process.cwd());
  const projectFree = freeDiskGbFor(dir, statfsSync);
  if (platform === 'win32') {
    const sysDrive = (process.env.SystemDrive || 'C:').replace(/\\*$/, '') + '\\';
    const sysFree = freeDiskGbFor(sysDrive, statfsSync);
    if (projectFree !== null && sysFree !== null) return Math.min(projectFree, sysFree);
    return sysFree !== null ? sysFree : projectFree;
  }
  return projectFree;
}

function probeNvidiaGpu(spawn = spawnSync) {
  const res = spawn('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: PROBE_TIMEOUT_MS,
    shell: false,
  });
  if (res.error || res.status !== 0 || !res.stdout) return { available: false, name: null, vramGb: 0 };
  let best = { available: false, name: null, vramGb: 0 };
  for (const line of String(res.stdout).split(/\r?\n/)) {
    const parts = line.split(',').map(s => s.trim());
    if (parts.length < 2) continue;
    const mib = Number(parts[1]);
    if (!Number.isFinite(mib) || mib <= 0) continue;
    const vramGb = roundGb(mib / 1024);
    if (vramGb > best.vramGb) best = { available: true, name: parts[0] || 'NVIDIA GPU', vramGb };
  }
  return best;
}

function probeDockerCapabilities() {
  if (!isDockerCliInstalled(PROBE_TIMEOUT_MS)) {
    return { cli: false, daemon: false, composeV2: false, nvidiaRuntime: false, vmRamGb: null };
  }
  if (!isDockerDaemonRunning(PROBE_TIMEOUT_MS)) {
    return { cli: true, daemon: false, composeV2: false, nvidiaRuntime: false, vmRamGb: null };
  }
  const composeV2 = composeKind() === 'plugin';
  let nvidiaRuntime = false;
  let vmRamGb = null;
  const info = dockerTry(['info', '--format', '{{json .}}'], {
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
  });
  if (!info.error && info.status === 0 && info.stdout) {
    try {
      const parsed = JSON.parse(String(info.stdout));
      const runtimes = (parsed && parsed.Runtimes) || {};
      nvidiaRuntime = Object.keys(runtimes).some(k => k.toLowerCase().includes('nvidia'));
      const memTotal = Number(parsed && parsed.MemTotal);
      if (Number.isFinite(memTotal) && memTotal > 0) vmRamGb = roundGb(memTotal / GIB);
    } catch { /* ignore malformed info output */ }
  }
  return { cli: true, daemon: true, composeV2, nvidiaRuntime, vmRamGb };
}

function probeHardware(options = {}) {
  const envOverride = process.env.CONTEXA_TEST_HARDWARE_PROBE;
  if (!options.ignoreTestHook && envOverride) {
    try {
      const parsed = JSON.parse(envOverride);
      const hostRamGb = Number(parsed.hostRamGb ?? 0);
      const dockerVmRamGb = parsed.dockerVmRamGb === undefined || parsed.dockerVmRamGb === null
        ? null : Number(parsed.dockerVmRamGb);
      const effectiveRamGb = dockerVmRamGb !== null ? Math.min(hostRamGb, dockerVmRamGb) : hostRamGb;
      return {
        platform: parsed.platform || process.platform,
        arch: parsed.arch || process.arch,
        isAppleSilicon: Boolean(parsed.isAppleSilicon),
        hostRamGb,
        dockerVmRamGb,
        effectiveRamGb,
        diskFreeGb: parsed.diskFreeGb === undefined ? 50 : parsed.diskFreeGb,
        nvidiaGpu: Boolean(parsed.nvidiaGpu),
        nvidiaGpuName: parsed.nvidiaGpuName || (parsed.nvidiaGpu ? 'NVIDIA GPU' : null),
        nvidiaVramGb: Number(parsed.nvidiaVramGb ?? 0),
        dockerCli: Boolean(parsed.dockerCli),
        dockerDaemon: Boolean(parsed.dockerDaemon),
        dockerComposeV2: Boolean(parsed.dockerComposeV2),
        dockerNvidiaRuntime: Boolean(parsed.dockerNvidiaRuntime),
        modelServerImage: Boolean(parsed.modelServerImage),
      };
    } catch { /* fall through to live probe */ }
  }

  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const isAppleSilicon = platform === 'darwin' && arch === 'arm64';
  const hostRamGb = options.hostRamGb !== undefined ? roundGb(options.hostRamGb) : readHostRamGb(platform);
  const diskFreeGb = options.diskFreeGb !== undefined
    ? options.diskFreeGb
    : readEffectiveDiskFreeGb(options.targetDir || process.cwd(), platform);
  const gpu = options.gpu || probeNvidiaGpu();
  const docker = options.docker || probeDockerCapabilities();
  const effectiveRamGb = docker.vmRamGb !== null && docker.vmRamGb !== undefined
    ? Math.min(hostRamGb, docker.vmRamGb)
    : hostRamGb;

  return {
    platform,
    arch,
    isAppleSilicon,
    hostRamGb,
    dockerVmRamGb: docker.vmRamGb,
    effectiveRamGb,
    diskFreeGb,
    nvidiaGpu: gpu.available,
    nvidiaGpuName: gpu.name,
    nvidiaVramGb: gpu.vramGb,
    dockerCli: docker.cli,
    dockerDaemon: docker.daemon,
    dockerComposeV2: docker.composeV2,
    dockerNvidiaRuntime: docker.nvidiaRuntime,
    modelServerImage: docker.nvidiaRuntime && imageBytes(catalog.tiers.vllm_gpu_16g.vllmImage) !== null,
  };
}

// The free space the model server needs: its image, the base model (8 GB) and the embedding model. An image that is here already,
// as after an installation that stopped at a later step, needs no room again.
function diskForModelServer(hw) {
  const { minDiskFreeVllmGb, vllmImageGb } = catalog.requirements;
  return hw.modelServerImage ? minDiskFreeVllmGb - vllmImageGb : minDiskFreeVllmGb;
}

// Where a model that decides can use the graphics hardware of this computer: 'docker' when a container reaches the NVIDIA card,
// 'native' when only an Ollama outside Docker does (Docker cannot use the card; on a Mac it never can), null when there is only the
// processor. A decision reads a prompt of thousands of tokens, which takes a processor tens of seconds: too slow for a request that
// waits for it. So no model that decides is offered there.
function graphicsForDecisions(hw) {
  const req = catalog.requirements;
  if (hw.nvidiaGpu && hw.nvidiaVramGb >= req.minGpu8gVramGb) return hw.dockerNvidiaRuntime ? 'docker' : 'native';
  if (hw.isAppleSilicon && hw.hostRamGb >= req.minAppleRamGb) return 'native';
  return null;
}

// What there is instead, for the message that says so.
function graphicsSummary(hw) {
  if (hw.nvidiaGpu) return `${hw.nvidiaGpuName || 'NVIDIA'} ${hw.nvidiaVramGb}GB`;
  return hw.isAppleSilicon ? `Apple Silicon ${hw.hostRamGb}GB RAM` : 'no NVIDIA GPU';
}

// Evaluates local host eligibility for Contexa Dedicated sLLM across 3 deployment tiers:
//   1. NVIDIA 16GB+ GPU (Docker Compose v2 + nvidia runtime) -> vLLM 4B (16K ctx) + GPU bge-m3
//   2. NVIDIA 8GB+ GPU (Docker Compose v2 + nvidia runtime, RAM >= 12GB) -> vLLM 4B in 4 bits (FP8 KV) + CPU Ollama bge-m3
//   3. Apple Silicon (RAM >= 16GB) -> Ollama 4B-GGUF + bge-m3
function evaluateDedicatedEligibility(hw) {
  const req = catalog.requirements;
  const diskOk = hw.diskFreeGb === null || hw.diskFreeGb >= req.minDiskFreeGb;
  const diskVllmOk = hw.diskFreeGb === null || hw.diskFreeGb >= diskForModelServer(hw);

  if (!diskOk) {
    return {
      eligible: false,
      tier: null,
      tierSpec: null,
      reasonCode: 'INSUFFICIENT_DISK',
      summary: `disk ${hw.diskFreeGb}GB < ${req.minDiskFreeGb}GB`,
      recommendedSpec: RECOMMENDED,
    };
  }

  if (hw.nvidiaGpu && hw.nvidiaVramGb >= req.minGpu16gVramGb
      && hw.dockerComposeV2 && hw.dockerNvidiaRuntime
      && hw.effectiveRamGb >= req.minGpuRamGb && diskVllmOk) {
    const spec = catalog.tiers.vllm_gpu_16g;
    return {
      eligible: true,
      tier: spec.id,
      tierSpec: spec,
      reasonCode: 'OK_VLLM_16G',
      summary: `${hw.nvidiaGpuName || 'NVIDIA'} ${hw.nvidiaVramGb}GB VRAM -> vLLM 4B`,
      recommendedSpec: null,
    };
  }

  if (hw.nvidiaGpu && hw.nvidiaVramGb >= req.minGpu8gVramGb
      && hw.dockerComposeV2 && hw.dockerNvidiaRuntime
      && hw.effectiveRamGb >= req.minGpuRamGb && diskVllmOk) {
    const spec = catalog.tiers.vllm_gpu_8g;
    return {
      eligible: true,
      tier: spec.id,
      tierSpec: spec,
      reasonCode: 'OK_VLLM_8G',
      summary: `${hw.nvidiaGpuName || 'NVIDIA'} ${hw.nvidiaVramGb}GB VRAM -> vLLM 4B (4-bit) + CPU bge-m3`,
      recommendedSpec: null,
    };
  }

  if (hw.isAppleSilicon && hw.hostRamGb >= req.minAppleRamGb) {
    const spec = catalog.tiers.ollama_apple_silicon;
    return {
      eligible: true,
      tier: spec.id,
      tierSpec: spec,
      reasonCode: 'OK_APPLE_SILICON',
      summary: `Apple Silicon ${hw.hostRamGb}GB RAM -> Ollama 4B-GGUF`,
      recommendedSpec: null,
    };
  }

  const gpuNote = hw.nvidiaGpu
    ? `GPU ${hw.nvidiaVramGb}GB${hw.dockerNvidiaRuntime ? '' : ' (no nvidia Docker runtime)'}, RAM ${hw.effectiveRamGb}GB`
    : `no GPU, RAM ${hw.effectiveRamGb}GB`;
  return {
    eligible: false,
    tier: null,
    tierSpec: null,
    reasonCode: 'INSUFFICIENT_HARDWARE',
    summary: diskVllmOk ? gpuNote : `${gpuNote}, disk ${hw.diskFreeGb}GB`,
    recommendedSpec: RECOMMENDED,
  };
}

// What keeps this computer from running the model server, each as the message that names it; empty when nothing does.
function modelServerGaps(hw) {
  const req = catalog.requirements;
  const gaps = [];
  if (!hw.nvidiaGpu || hw.nvidiaVramGb < req.minGpu8gVramGb) gaps.push({ key: 'models.need.gpu' });
  if (!hw.dockerCli) gaps.push({ key: 'models.need.docker' });
  else if (!hw.dockerDaemon) gaps.push({ key: 'models.need.dockerRunning' });
  else {
    if (!hw.dockerComposeV2) gaps.push({ key: 'models.need.compose' });
    if (!hw.dockerNvidiaRuntime) gaps.push({ key: 'models.need.dockerGpu' });
  }
  if (hw.effectiveRamGb < req.minGpuRamGb) gaps.push({ key: 'models.need.memory', args: [req.minGpuRamGb, hw.effectiveRamGb] });
  if (hw.diskFreeGb !== null && hw.diskFreeGb < diskForModelServer(hw)) {
    gaps.push({ key: 'models.need.disk', args: [diskForModelServer(hw), hw.diskFreeGb] });
  }
  return gaps;
}

module.exports = {
  catalog,
  readHostRamGb,
  freeDiskGbFor,
  readEffectiveDiskFreeGb,
  probeNvidiaGpu,
  probeDockerCapabilities,
  probeHardware,
  evaluateDedicatedEligibility,
  graphicsForDecisions,
  graphicsSummary,
  modelServerGaps,
};
