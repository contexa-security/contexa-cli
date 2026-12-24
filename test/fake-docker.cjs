'use strict';

// Stands in for the docker command (CONTEXA_TEST_DOCKER). Images and the file systems of containers are kept in the folder
// FAKE_DOCKER_DIR; every call is written to calls.jsonl. It answers only what the CLI uses for a bundle, with the rules of the
// real command that matter there: an unknown image is an error, and `docker cp` makes no missing parent folder.
// FAKE_DOCKER_STOPPED: the command is there, the program behind it does not run.

const fs = require('node:fs');
const path = require('node:path');

const home = process.env.FAKE_DOCKER_DIR;
const args = process.argv.slice(2);
const imagesFile = path.join(home, 'images.json');
const MOUNTS = { vllm: ['root/.cache/huggingface'], ollama: ['root/.ollama'], 'ollama-cpu': ['root/.ollama'] };

function images() {
  try { return JSON.parse(fs.readFileSync(imagesFile, 'utf8')); } catch { return []; }
}

function addImage(name) {
  fs.writeFileSync(imagesFile, JSON.stringify([...new Set([...images(), name])]));
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

// `container:/path` in the folder of that container; anything else is a path of this computer ("C:\..." has one letter).
function locate(name) {
  const match = name.match(/^([\w.-]{2,}):(\/.*)$/);
  if (!match) return { file: name, inContainer: false };
  const root = path.join(home, 'containers', match[1]);
  if (!fs.existsSync(root)) fail(`Error response from daemon: No such container: ${match[1]}`);
  return { file: path.join(root, match[2]), inContainer: true };
}

fs.mkdirSync(home, { recursive: true });
fs.appendFileSync(path.join(home, 'calls.jsonl'), `${JSON.stringify(args)}\n`);

if (args[0] === '--version') process.exit(0);
if (process.env.FAKE_DOCKER_STOPPED) fail('Cannot connect to the Docker daemon');

if (args[0] === 'info') process.exit(0);
else if (args[0] === 'compose') {
  if (args[1] === 'version') process.exit(0);
  const create = args.indexOf('create');
  if (args[1] !== '-p' || create < 0) fail(`unexpected: ${args.join(' ')}`);
  for (const service of args.slice(create + 1).filter(item => !item.startsWith('-'))) {
    for (const mount of MOUNTS[service]) {
      fs.mkdirSync(path.join(home, 'containers', `contexa-local-${service}`, mount), { recursive: true });
    }
  }
} else if (args[0] === 'image' && args[1] === 'inspect') {
  const name = args[args.length - 1];
  if (!images().includes(name)) fail(`Error response from daemon: No such image: ${name}`);
  process.stdout.write('1000\n');
} else if (args[0] === 'pull') {
  addImage(args[args.length - 1]);
} else if (args[0] === 'save') {
  const [, option, file, name] = args;
  if (option !== '-o' || !images().includes(name)) fail(`Error response from daemon: reference does not exist: ${name}`);
  fs.writeFileSync(file, `image ${name}\n`);
} else if (args[0] === 'load') {
  addImage(fs.readFileSync(args[2], 'utf8').match(/^image (\S+)$/m)[1]);
} else if (args[0] === 'cp') {
  const from = locate(args[1]);
  const to = locate(args[2]);
  const content = /[\\/]\.$/.test(args[1]);
  if (!fs.existsSync(from.file)) fail(`Could not find the file ${args[1]}`);
  if (!fs.existsSync(path.dirname(to.file)) || (content && !fs.existsSync(to.file))) fail(`Could not find the folder ${args[2]}`);
  fs.cpSync(content ? path.dirname(path.join(from.file, 'x')) : from.file, to.file, { recursive: true });
} else {
  fail(`unexpected: ${args.join(' ')}`);
}
