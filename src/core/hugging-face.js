'use strict';

// Hugging Face over its HTTP API: what `contexa model` downloads from it and uploads to it.
//
//   the API               https://huggingface.co/.well-known/openapi.json
//   uploads of large files https://huggingface.co/docs/hub/xet/legacy-git-lfs - Git LFS, for clients without the Xet protocol
//   Git LFS               https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md, and "multipart", the Hub's own addition
//
// A token goes to Hugging Face only. The addresses the file storage gives out carry their own permission, so they get no token,
// and neither they nor the token are ever part of a message.

const fs = require('fs-extra');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { modelError } = require('./model-error');

const DOWNLOAD_IDLE_TIMEOUT_MS = 60000;
// The Hub may work for a while on what it was given before it answers.
const UPLOAD_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const UPLOAD_ATTEMPTS = 3;
const FILES_PER_REQUEST = 100;
const SAMPLE_BYTES = 512;
const LFS_TYPE = 'application/vnd.git-lfs+json';
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

// HF_ENDPOINT is the variable Hugging Face's own tools read for a mirror.
function hubUrl() {
  return (process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/+$/, '');
}

// The token where Hugging Face's own tools look for it: HF_TOKEN, or the file their sign-in leaves. Null when there is none.
function readToken() {
  const home = process.env.HF_HOME || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'huggingface');
  let token = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN;
  if (!token) {
    try {
      token = fs.readFileSync(process.env.HF_TOKEN_PATH || path.join(home, 'token'), 'utf8');
    } catch {
      return null;
    }
  }
  return token.trim() || null;
}

// --- downloads --------------------------------------------------------------------------------

// The token goes along only while the address is one of the Hub itself.
function request(url, token) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const permission = token && url.startsWith(`${hubUrl()}/`) ? { authorization: `Bearer ${token}` } : {};
    const pending = client.get(url, { timeout: DOWNLOAD_IDLE_TIMEOUT_MS, headers: { 'user-agent': 'contexa-cli', ...permission } }, resolve);
    pending.on('timeout', () => pending.destroy(new Error('no answer')));
    pending.on('error', reject);
  });
}

// The answer to a GET, after following the addresses the Hub sends the reader on to.
async function open(url, token) {
  let address = url;
  for (let hop = 0; hop < 6; hop += 1) {
    const response = await request(address, token);
    if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
      response.resume();
      address = new URL(response.headers.location, address).href;
      continue;
    }
    if (response.statusCode !== 200) {
      response.resume();
      throw Object.assign(new Error(`HTTP ${response.statusCode}`), { status: response.statusCode });
    }
    return response;
  }
  throw new Error('too many redirects');
}

const downloadError = (url, error) => modelError('MODEL_DOWNLOAD_FAILED', 'models.error.download', url, error.message);

// `token` and `repository`: of files that are given to some accounts only.
async function download(url, target, token, repository) {
  try {
    await pipeline(await open(url, token), fs.createWriteStream(target));
  } catch (error) {
    // For a repository that an account may not read, the Hub can answer as if it were not there.
    if (token && [401, 403, 404].includes(error.status)) throw await refused(repository, token, error);
    throw downloadError(url, error);
  }
}

// Which of the three it is: a sign-in that is no longer good, an account that was not let in (or not yet), or one that cannot be told.
async function refused(repository, token, error) {
  const page = `https://huggingface.co/${repository}`;
  let account;
  try {
    const chunks = [];
    for await (const chunk of await open(`${hubUrl()}/api/whoami-v2`, token)) chunks.push(chunk);
    account = String(JSON.parse(Buffer.concat(chunks).toString('utf8')).name || '');
  } catch (reason) {
    if (reason.status === 401) return modelError('MODEL_ACCESS_SIGN_IN_ENDED', 'models.error.accessSignInEnded', page);
  }
  return /^[\w.-]{1,96}$/.test(account || '')
    ? modelError('MODEL_ACCESS_REFUSED', 'models.error.accessRefused', page, account, error.message)
    : modelError('MODEL_ACCESS_REFUSED', 'models.error.accessRefusedUnknown', page, error.message);
}

// The files of a repository at a commit: { path, bytes, sha256 } for a large file, { path, bytes, blob } (git's own sha1) for
// the others.
async function repositoryFiles(repository, commit) {
  const files = [];
  let url = `${hubUrl()}/api/models/${repository}/tree/${commit}?recursive=true`;
  try {
    while (url) {
      const response = await open(url);
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      for (const item of JSON.parse(Buffer.concat(chunks).toString('utf8'))) {
        if (item.type !== 'file') continue;
        const inside = !/[\\:]/.test(item.path) && path.posix.normalize(item.path) === item.path && !/^(\.\.)?\//.test(item.path);
        if (!inside) throw new Error(`unusable file name ${item.path}`);
        files.push({ path: item.path, bytes: item.size, ...(item.lfs ? { sha256: item.lfs.oid } : { blob: item.oid }) });
      }
      const next = String(response.headers.link || '').match(/<([^>]+)>;\s*rel="next"/);
      url = next ? new URL(next[1], url).href : null;
    }
  } catch (error) {
    throw downloadError(url, error);
  }
  return files;
}

// --- uploads ----------------------------------------------------------------------------------

// One request; `body` is a text, or { file, start, end } for that part of a file.
function send(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const length = typeof body === 'string' ? Buffer.byteLength(body) : body && body.end - body.start;
    const pending = client.request(url, {
      method,
      timeout: UPLOAD_IDLE_TIMEOUT_MS,
      // A connection of its own: one kept from before a long upload may be closed at the other end by now.
      agent: false,
      headers: { 'user-agent': 'contexa-cli', ...(body ? { 'content-length': length } : {}), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8'),
      }));
      response.on('error', reject);
    });
    pending.on('timeout', () => pending.destroy(new Error('no answer')));
    pending.on('error', reject);
    if (body && body.file) {
      fs.createReadStream(body.file, { start: body.start, end: body.end - 1 }).on('error', error => pending.destroy(error)).pipe(pending);
    } else {
      pending.end(body || undefined);
    }
  });
}

const succeeded = answer => answer.status >= 200 && answer.status < 300;

function parsed(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function groups(items) {
  return Array.from({ length: Math.ceil(items.length / FILES_PER_REQUEST) }, (_, index) =>
    items.slice(index * FILES_PER_REQUEST, (index + 1) * FILES_PER_REQUEST));
}

async function sample(file) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(SAMPLE_BYTES), 0, SAMPLE_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('base64');
  } finally {
    await handle.close();
  }
}

// Uploads for the owner of `token`.
function publisher(token) {
  const hub = hubUrl();
  const failure = reason => modelError('MODEL_PUBLISH_FAILED', 'models.error.publish', String(reason).split(token).join('***'));

  async function call(method, url, { body = null, type = 'application/json', withToken = true, absent = () => false } = {}) {
    const headers = {
      ...(withToken ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': type } : {}),
      ...(type === LFS_TYPE ? { accept: LFS_TYPE } : {}),
    };
    let answer;
    try {
      answer = await send(method, url, headers, body);
    } catch (error) {
      throw failure(error.message);
    }
    const value = parsed(answer.text);
    if (succeeded(answer)) return value;
    const reason = (value && (value.error || value.message)) || answer.headers['x-error-message'] || '';
    if (absent(answer.status, reason)) return null;
    const text = `HTTP ${answer.status} ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`.trim().split(token).join('***');
    throw [401, 403].includes(answer.status) ? modelError('MODEL_TOKEN_REFUSED', 'models.error.tokenRefused', text) : failure(text);
  }

  // The repository as this token sees it, or null. The Hub answers 401 as well for one that is not there; a token it does not
  // know is told apart by its text.
  function repository(name) {
    return call('GET', `${hub}/api/models/${name}`, {
      absent: (status, reason) => status === 404 || (status === 401 && !/credentials/i.test(reason)),
    });
  }

  function createRepository(name, isPrivate) {
    const [organization, repositoryName] = name.split('/');
    return call('POST', `${hub}/api/repos/create`, {
      body: JSON.stringify({ type: 'model', organization, name: repositoryName, private: isPrivate }),
    });
  }

  // Which files the Hub wants in its file storage; the others travel in the commit itself.
  async function largeFiles(name, files) {
    const large = [];
    for (const group of groups(files)) {
      // The Hub is told that Xet is known, so a repository that takes large files over Xet only says so here, before any upload.
      const answer = await call('POST', `${hub}/api/models/${name}/preupload/main`, {
        body: JSON.stringify({
          supportsXetUploadMode: true,
          files: await Promise.all(group.map(async file => ({ path: file.path, size: file.bytes, sample: await sample(file.file) }))),
        }),
      });
      const modes = new Map(((answer && answer.files) || []).map(file => [file.path, file]));
      for (const file of group) {
        const { uploadMode, shouldIgnore } = modes.get(file.path) || {};
        if (shouldIgnore) throw failure(`.gitignore of ${name}: ${file.path}`);
        if (uploadMode === 'xet') throw modelError('MODEL_REPOSITORY_UNSUPPORTED', 'models.error.repositoryUnsupported', name);
        // The storage takes no empty file.
        if (uploadMode === 'lfs' && file.bytes > 0) large.push(file);
      }
    }
    return large;
  }

  async function put(file, url, start, end) {
    for (let attempt = 1; ; attempt += 1) {
      const answer = await send('PUT', url, {}, { file: file.file, start, end }).catch(error => ({ status: 0, reason: error.code }));
      if (succeeded(answer)) return answer.headers.etag;
      const refused = answer.status >= 400 && answer.status < 500;
      if (refused || attempt === UPLOAD_ATTEMPTS) throw failure(`${file.path}: ${answer.reason || `HTTP ${answer.status}`}`);
      await new Promise(resolve => setTimeout(resolve, attempt * 1000));
    }
  }

  async function store(name, large, report) {
    const unique = [...new Map(large.map(file => [file.sha256, file])).values()];
    for (const group of groups(unique)) {
      const answer = await call('POST', `${hub}/${name}.git/info/lfs/objects/batch`, {
        type: LFS_TYPE,
        body: JSON.stringify({
          operation: 'upload', transfers: ['basic', 'multipart'], hash_algo: 'sha256', ref: { name: 'main' },
          objects: group.map(file => ({ oid: file.sha256, size: file.bytes })),
        }),
      });
      const objects = new Map(((answer && answer.objects) || []).map(object => [object.oid, object]));
      for (const file of group) {
        const object = objects.get(file.sha256);
        if (!object || object.error) throw failure(`${file.path}: ${object ? object.error.message : 'no answer'}`);
        const { upload, verify } = object.actions || {};
        // Without an upload address the storage has the file already.
        if (!upload) continue;
        const partBytes = Number((upload.header || {}).chunk_size) || 0;
        if (partBytes) await putParts(file, upload, partBytes, report);
        else {
          report(file, 1, 1);
          await put(file, upload.href, 0, file.bytes);
        }
        if (verify) {
          await call('POST', verify.href, {
            withToken: verify.href.startsWith(`${hub}/`), body: JSON.stringify({ oid: file.sha256, size: file.bytes }),
          });
        }
      }
    }
  }

  // "multipart": the header names one address for each part, by its number, and `href` takes the list of what arrived.
  async function putParts(file, { href, header }, partBytes, report) {
    const addresses = Object.keys(header).filter(key => /^\d+$/.test(key)).sort((left, right) => left - right).map(key => header[key]);
    if (addresses.length !== Math.ceil(file.bytes / partBytes)) throw failure(`${file.path}: ${addresses.length} parts`);
    const parts = [];
    for (const [index, address] of addresses.entries()) {
      report(file, index + 1, addresses.length);
      const etag = await put(file, address, index * partBytes, Math.min(file.bytes, (index + 1) * partBytes));
      if (!etag) throw failure(`${file.path}: part ${index + 1} was not confirmed`);
      parts.push({ partNumber: index + 1, etag });
    }
    await call('POST', href, { type: LFS_TYPE, withToken: false, body: JSON.stringify({ oid: file.sha256, parts }) });
  }

  // Puts the files ({ path, file, bytes, sha256 }) into the repository as one commit; before it, the repository is as it was.
  // `report(file, part, parts)` is called for every upload to the file storage. Answers { commit, url }.
  async function publish(name, files, summary, report) {
    const large = await largeFiles(name, files);
    await store(name, large, report);
    const lines = [{ key: 'header', value: { summary, description: '' } }];
    for (const file of files) {
      lines.push(large.includes(file)
        ? { key: 'lfsFile', value: { path: file.path, algo: 'sha256', oid: file.sha256, size: file.bytes } }
        : { key: 'file', value: { path: file.path, encoding: 'base64', content: (await fs.readFile(file.file)).toString('base64') } });
    }
    const answer = await call('POST', `${hub}/api/models/${name}/commit/main`, {
      type: 'application/x-ndjson', body: `${lines.map(line => JSON.stringify(line)).join('\n')}\n`,
    });
    if (!answer || !answer.commitOid) throw failure('no commit in the answer');
    return { commit: answer.commitOid, url: answer.commitUrl };
  }

  return { repository, createRepository, publish };
}

module.exports = { REPOSITORY, download, hubUrl, publisher, readToken, repositoryFiles };
