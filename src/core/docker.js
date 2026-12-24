'use strict';

// Centralized docker / docker-compose execution helpers.
//
// Every docker invocation in the CLI MUST go through this module. The
// previous code spread execSync(`docker ...`) calls across init.js /
// preflight.js / simulate.js, which interpolated arbitrary values into
// a shell command. Two problems:
//
//   1. Shell injection surface. A model name like "a;rm -rf /" would expand
//      into the shell unmodified. This module passes args as an array to
//      spawnSync without `shell: true`, so the OS executes docker directly
//      with each argument as a separate argv entry.
//
//   2. Inconsistent error semantics. execSync throws on non-zero exit but
//      spawnSync returns a result object. Mixing both styles made callers
//      unsure whether to wrap in try/catch. dockerSync() restores the
//      throw-on-non-zero contract, dockerTry() returns the result object
//      so callers that need to branch on status can do so cleanly.

const { spawnSync } = require('child_process');
const { TIMEOUTS } = require('./timeouts');
const DEFAULT_DOCKER_TIMEOUT_MS = TIMEOUTS.dockerDefaultMs;
// Saving, loading or copying tens of gigabytes.
const DOCKER_WORK_TIMEOUT_MS = 60 * 60 * 1000;

// Test hook: CONTEXA_TEST_DOCKER names a script that stands in for the docker command.
function spawnDocker(args, opts) {
  const script = process.env.CONTEXA_TEST_DOCKER;
  return script ? spawnSync(process.execPath, [script, ...args], opts) : spawnSync('docker', args, opts);
}

function boundedOptions(opts, defaultTimeoutMs = DEFAULT_DOCKER_TIMEOUT_MS) {
  return opts.timeout === undefined ? { ...opts, timeout: defaultTimeoutMs } : opts;
}

// Run `docker <args>` and throw if the process exits non-zero or fails to
// spawn. Mirrors execSync's contract so existing call sites can switch over
// without restructuring control flow.
function dockerSync(args, opts = {}) {
  const r = spawnDocker(args, { ...boundedOptions(opts), shell: false });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const err = new Error(`docker ${args.join(' ')} exited with status ${r.status}`);
    err.status = r.status;
    err.stdout = r.stdout;
    err.stderr = r.stderr;
    throw err;
  }
  return r;
}

// Run `docker <args>` without throwing. Caller inspects the result object.
// Use this when non-zero exit is a meaningful signal (e.g. health probes,
// presence checks) rather than an error.
function dockerTry(args, opts = {}) {
  return spawnDocker(args, { ...boundedOptions(opts), shell: false });
}

// A docker command that may work for long. When it fails, the last line it wrote is the reason.
function dockerWork(args) {
  const r = dockerTry(args, { stdio: 'pipe', timeout: DOCKER_WORK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  if (!r.error && r.status === 0) return;
  const reason = r.error ? r.error.message : r.stderr.toString().trim().split(/\r?\n/).pop();
  const error = new Error(`docker ${args[0]}: ${reason}`);
  error.code = 'DOCKER_FAILED';
  error.messageKey = 'local.error.docker';
  error.messageArgs = [args[0], reason];
  throw error;
}

// The size of an image of this computer in bytes, or null when it is not here.
function imageBytes(name) {
  const r = dockerTry(['image', 'inspect', '--format', '{{.Size}}', name], { stdio: 'pipe', timeout: TIMEOUTS.dockerInspectMs * 2 });
  return !r.error && r.status === 0 ? Number(r.stdout.toString().trim()) || 0 : null;
}

// Which Compose is available: the `docker compose` plugin (v2), or the standalone
// `docker-compose` (v1) that Debian/Ubuntu's docker.io package installs instead. Resolved once.
let composeFlavor;
function composeKind() {
  if (composeFlavor !== undefined) return composeFlavor;
  const plugin = spawnDocker(['compose', 'version'], { stdio: 'ignore', timeout: TIMEOUTS.dockerCliProbeMs * 3, shell: false });
  if (!plugin.error && plugin.status === 0) {
    composeFlavor = 'plugin';
  } else {
    const standalone = spawnSync('docker-compose', ['version'], { stdio: 'ignore', timeout: TIMEOUTS.dockerCliProbeMs * 3, shell: false });
    composeFlavor = !standalone.error && standalone.status === 0 ? 'standalone' : null;
  }
  return composeFlavor;
}

// Run `docker compose <args>` (or `docker-compose <args>`) in the given working directory. Same
// array-arg safety guarantee as dockerSync. cwd is required because compose is always scoped to
// a specific directory in this CLI.
function dockerCompose(args, opts = {}) {
  if (composeKind() === 'standalone') {
    return spawnSync('docker-compose', args, { ...boundedOptions(opts), shell: false });
  }
  return spawnDocker(['compose', ...args], { ...boundedOptions(opts), shell: false });
}

// True if the docker CLI is on PATH. Used by detector.js / preflight.js to
// distinguish "not installed" from "installed but daemon stopped".
function isDockerCliInstalled(timeoutMs = TIMEOUTS.dockerCliProbeMs) {
  const r = dockerTry(['--version'], { stdio: 'ignore', timeout: timeoutMs });
  return !r.error && r.status === 0;
}

// True if the docker daemon is reachable. Assumes isDockerCliInstalled()
// already returned true.
function isDockerDaemonRunning(timeoutMs = TIMEOUTS.dockerInspectMs) {
  const r = dockerTry(['info'], { stdio: 'ignore', timeout: timeoutMs });
  return !r.error && r.status === 0;
}

function inspectDockerLabels(type, name) {
  const args = type === 'container'
    ? ['inspect', '--type', 'container', '--format', '{{json .Config.Labels}}', name]
    : [type, 'inspect', '--format', '{{json .Labels}}', name];
  const result = dockerTry(args, { stdio: 'pipe', timeout: TIMEOUTS.dockerInspectMs });
  if (result.error || result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout.toString().trim() || '{}') || {};
  } catch {
    const error = new Error(`Docker labels are unreadable: ${type} ${name}`);
    error.code = 'DOCKER_LABELS_UNREADABLE';
    throw error;
  }
}

async function dockerComposeDown(projectName, infraDir, env, options = {}) {
  const removeVolumes = options.removeVolumes !== false;
  const args = ['-p', projectName, 'down'];
  if (removeVolumes) args.push('-v');
  args.push('--timeout', '0');
  const result = dockerCompose(args, {
    cwd: infraDir,
    stdio: 'pipe',
    env,
    timeout: TIMEOUTS.dockerComposeRollbackMs,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString().trim() : 'Unknown error';
    const error = new Error(`docker compose down failed for ${projectName}: ${stderr}`);
    error.code = 'DOCKER_COMPOSE_DOWN_FAILED';
    throw error;
  }
  return { skipped: false };
}

module.exports = {
  dockerSync,
  dockerTry,
  dockerWork,
  imageBytes,
  dockerCompose,
  composeKind,
  DEFAULT_DOCKER_TIMEOUT_MS,
  isDockerCliInstalled,
  isDockerDaemonRunning,
  inspectDockerLabels,
  dockerComposeDown,
};
