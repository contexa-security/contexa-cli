'use strict';

// Ollama's HTTP API: downloads a model and shows the progress on a spinner, and puts a model of our own into it.

const fs = require('fs');
const http = require('http');
const { TIMEOUTS } = require('./timeouts');

function configuredPullTimeoutMs() {
  const raw = process.env.CONTEXA_OLLAMA_PULL_TIMEOUT_MS;
  if (raw === undefined || raw === '') return TIMEOUTS.ollamaPullMs;

  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0 || value > TIMEOUTS.ollamaPullMaximumMs) {
    throw new Error(
      `CONTEXA_OLLAMA_PULL_TIMEOUT_MS must be an integer between 1 and ${TIMEOUTS.ollamaPullMaximumMs}`
    );
  }
  return value;
}

function pullOllamaModelWithProgress(port, modelName, spinnerInstance, stepTextTemplate, options = {}) {
  const timeoutMs = options.timeoutMs === undefined
    ? configuredPullTimeoutMs()
    : Number(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new Error('Ollama pull timeout must be greater than zero'));
  }

  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({ name: modelName });
    let request;
    let response;
    let settled = false;
    let buffer = '';

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) {
        if (response && !response.destroyed) response.destroy();
        if (request && !request.destroyed) request.destroy();
        reject(error);
        return;
      }
      resolve();
    };

    const processLine = (line) => {
      if (!line.trim() || settled) return;
      let payload;
      try {
        payload = JSON.parse(line);
      } catch (_) {
        return;
      }
      if (payload.error) {
        finish(new Error(payload.error));
        return;
      }
      const statusText = payload.status || 'pulling';
      if (payload.total && payload.completed) {
        const percent = Math.floor((payload.completed / payload.total) * 100);
        spinnerInstance.text = `${stepTextTemplate} [${percent}%]`;
      } else {
        spinnerInstance.text = `${stepTextTemplate} (${statusText})`;
      }
    };

    const deadline = setTimeout(() => {
      finish(new Error(`Ollama model pull exceeded ${timeoutMs}ms: ${modelName}`));
    }, timeoutMs);

    request = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/api/pull',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    }, (res) => {
      response = res;
      if (res.statusCode !== 200) {
        res.resume();
        finish(new Error(`Ollama returned status ${res.statusCode}`));
        return;
      }

      res.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();
        lines.forEach(processLine);
      });
      res.on('aborted', () => finish(new Error(`Ollama response was aborted: ${modelName}`)));
      res.on('error', finish);
      res.on('end', () => {
        processLine(buffer);
        if (!settled) finish();
      });
    });

    request.setTimeout(Math.min(timeoutMs, TIMEOUTS.socketIdleMs), () => {
      finish(new Error(`Ollama model pull connection was idle: ${modelName}`));
    });
    request.on('error', finish);
    request.end(postData);
  });
}

// How the messages of a request are written for the Contexa model: as they were when it was trained. It is said here because not
// every version of Ollama reads it from the file; one that does not would leave the system prompt out.
const CHAT_TEMPLATE = '{{ range .Messages }}<|im_start|>{{ .Role }}\n{{ .Content }}<|im_end|>\n{{ end }}<|im_start|>assistant\n';

// One request; answers { status, text }. `body` is JSON, or a file that is sent as it is.
function ask(url, { method = 'POST', body = null, file = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : Buffer.from(JSON.stringify(body));
    const length = file ? fs.statSync(file).size : data ? data.length : 0;
    const request = http.request(url, { method, headers: { 'content-type': 'application/json', 'content-length': length } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    request.setTimeout(TIMEOUTS.socketIdleMs, () => request.destroy(new Error(`Ollama did not answer: ${url}`)));
    request.on('error', reject);
    if (file) fs.createReadStream(file).on('error', error => request.destroy(error)).pipe(request);
    else request.end(data);
  });
}

function accepted({ status, text }, what) {
  if (status < 200 || status > 299) throw new Error(`Ollama refused ${what} (${status}): ${text.slice(0, 200)}`);
  return text;
}

// The sha256 of the file a model of this Ollama was made from, or null when it has no such model.
async function modelFileOf(baseUrl, model) {
  const answer = await ask(`${baseUrl}/api/show`, { body: { model } });
  if (answer.status !== 200) return null;
  const from = /^FROM .*sha256[-:]([0-9a-f]{64})\s*$/m.exec(JSON.parse(answer.text).modelfile || '');
  return from ? from[1] : null;
}

// Makes `model` run this GGUF file. A model of that name made from another file is replaced; the same one is left alone.
async function serveFile(baseUrl, model, file, sha256) {
  if (await modelFileOf(baseUrl, model) === sha256) return;
  const blob = `${baseUrl}/api/blobs/sha256:${sha256}`;
  if ((await ask(blob, { method: 'HEAD' })).status !== 200) accepted(await ask(blob, { file }), 'the file');
  accepted(await ask(`${baseUrl}/api/create`, {
    body: { model, files: { [`${model}.gguf`]: `sha256:${sha256}` }, template: CHAT_TEMPLATE, stream: false },
  }), 'the model');
  if (await modelFileOf(baseUrl, model) !== sha256) throw new Error(`Ollama does not run the file it was given as ${model}`);
}

module.exports = {
  modelFileOf,
  serveFile,
  pullOllamaModelWithProgress,
  configuredPullTimeoutMs,
};
