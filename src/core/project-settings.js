'use strict';

// What a project's settings files say: Contexa's own file and the application's, read the way Spring takes them, and
// whether the requests of the project go to the Contexa model.

const fs = require('fs-extra');
const path = require('path');
const yaml = require('js-yaml');
const { t } = require('./i18n');
const local = require('./local-infra');
const {
  AGENTS_SUFFIX, CONFIG_DIR_FILE, DEDICATED_MODEL, FALLBACK_FILE, FALLBACK_IMPORT, isContexaSettings,
} = require('./injector/config');

function resolvePlaceholder(value, environment = process.env) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([A-Za-z0-9_.-]+)(?::([^}]*))?\}/g, (match, name, fallback) => {
    if (environment[name] !== undefined && environment[name] !== '') return environment[name];
    return fallback === undefined ? match : fallback;
  });
}

function readYamlValue(file, dottedKey) {
  try {
    for (const document of yaml.loadAll(fs.readFileSync(file, 'utf8'))) {
      let node = document;
      for (const part of dottedKey.split('.')) {
        if (!node || typeof node !== 'object') { node = undefined; break; }
        node = node[part];
      }
      if (node !== undefined && node !== null && typeof node !== 'object') return String(node);
    }
  } catch { /* unreadable: reported by the settings check */ }
  return null;
}

function readPropertiesValue(file, dottedKey) {
  try {
    const match = fs.readFileSync(file, 'utf8').match(
      new RegExp(`^\\s*${dottedKey.replace(/[.-]/g, '\\$&')}\\s*[=:]\\s*(.*)$`, 'm'));
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

// The effective value of a key, looking where Spring would: Contexa's settings file first
// (it has precedence), then the application's own files.
function configValue(settingsFile, hostFiles, dottedKey) {
  const candidates = [settingsFile, ...hostFiles].filter(Boolean);
  for (const file of candidates) {
    const value = file.endsWith('.properties') ? readPropertiesValue(file, dottedKey) : readYamlValue(file, dottedKey);
    if (value !== null) return resolvePlaceholder(value);
  }
  return null;
}

// Contexa's settings file of a project and the application's own files, in the order Spring takes them.
// config/application.yml is Contexa's only when Contexa wrote it; an application that keeps its own file there has
// Contexa's settings in application-contexa.yml. `notLoaded` is that file when nothing imports it.
async function projectSettings(project) {
  const configDirFile = path.join(project.projectDir, CONFIG_DIR_FILE);
  const fallbackFile = path.join(project.projectDir, FALLBACK_FILE);
  const hostFiles = project.applicationConfigPaths.filter(file => /application\.(?:yml|yaml|properties)$/.test(file))
    .concat(project.configDirPaths || []);
  if (isContexaSettings(await fs.readFile(configDirFile, 'utf8').catch(() => ''))) {
    return { settingsFile: configDirFile, hostFiles, notLoaded: null };
  }
  if (!await fs.pathExists(fallbackFile)) return { settingsFile: null, hostFiles, notLoaded: null };
  const imported = hostFiles.concat(
    ['application.yml', 'application.yaml', 'application.properties']
      .map(name => path.join(project.projectDir, 'src', 'main', 'resources', 'config', name)))
    .some(file => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(FALLBACK_IMPORT));
  return imported ? { settingsFile: fallbackFile, hostFiles, notLoaded: null } : { settingsFile: null, hostFiles, notLoaded: fallbackFile };
}

function parseJdbcUrl(url) {
  const match = String(url || '').match(/^jdbc:postgresql:\/\/([^:/?]+)(?::(\d+))?\/([^?]+)/);
  return match ? { host: match[1], port: Number(match[2] || 5432), database: match[3] } : null;
}

// The file a key takes its value from, by name; null when no file sets it.
function configSource({ settingsFile, hostFiles }, dottedKey) {
  const file = [settingsFile, ...hostFiles].filter(Boolean).find(candidate => configValue(candidate, [], dottedKey) !== null);
  if (!file) return null;
  // config/application.yml and the application's own application.yml differ by the folder only.
  const inConfig = path.basename(path.dirname(file)) === 'config';
  return inConfig ? `config/${path.basename(file)}` : path.basename(file);
}

function sameServer(left, right) {
  try {
    const address = value => new URL(value).host.replace(/^localhost\b/, '127.0.0.1');
    return address(left) === address(right);
  } catch {
    return false;
  }
}

// The Ollama a project takes its embeddings from: one of their own, or the one that serves its chat model.
function embeddingServer({ settingsFile, hostFiles }) {
  const own = configValue(settingsFile, hostFiles, 'contexa.llm.embedding.ollama.dedicated-runtime-enabled') === 'true';
  return configValue(settingsFile, hostFiles, own ? 'contexa.llm.embedding.ollama.base-url' : 'contexa.llm.chat.ollama.base-url')
    || local.NATIVE_OLLAMA_URL;
}

// What in the settings keeps the decisions of a project away from the Contexa model: its name, the connection the calls
// take, the server they go to, and an embedding model of the application's own choice that its server does not have (the one
// contexa names is downloaded by contexa). A value the application sets itself is never overwritten by contexa, so each is
// told with the key, the file and the value it needs.
// `inOllama`: Ollama runs the model from a file. `serverUrl`: where the model runs, or null when that is not known.
// `forAgents`: the edition in use has an adapter of its own for the requests of agents.
async function modelSettingProblems(settings, { inOllama = false, serverUrl = null, forAgents = false } = {}) {
  const value = key => configValue(settings.settingsFile, settings.hostFiles, key);
  const problems = [];
  const model = value(inOllama ? 'contexa.llm.chat.ollama.model' : 'contexa.security.tiered.llm.layer1.model');
  if (model !== DEDICATED_MODEL) problems.push(t('models.project.otherModel', model || '-', DEDICATED_MODEL));
  const agentKey = 'contexa.security.tiered.llm.layer1.agent-model';
  const agentModel = forAgents ? value(agentKey) : null;
  if (forAgents && agentModel !== `${DEDICATED_MODEL}${AGENTS_SUFFIX}`) {
    problems.push(t('models.project.noAgentModel', agentKey, agentModel || '-', `${DEDICATED_MODEL}${AGENTS_SUFFIX}`));
  }
  const priorityKey = 'contexa.llm.selection.chat.priority';
  const priority = value(priorityKey);
  const connection = inOllama ? 'ollama' : 'openai';
  if (priority && priority.split(',')[0].trim() !== connection) {
    problems.push(t('models.project.otherValue', priorityKey, priority, configSource(settings, priorityKey), connection));
  }
  const url = value(inOllama ? 'contexa.llm.chat.ollama.base-url' : 'spring.ai.openai.base-url');
  if (serverUrl && !sameServer(url, serverUrl)) problems.push(t('models.project.otherServer', url || '-', serverUrl));
  const embeddingKey = 'contexa.llm.embedding.ollama.model';
  const embedding = configValue(settings.settingsFile, [], embeddingKey) === null ? value(embeddingKey) : null;
  if (embedding && value('contexa.llm.selection.embedding.priority') === 'ollama') {
    const embeddingUrl = embeddingServer(settings);
    const present = await local.ollamaModels(embeddingUrl);
    if (present && !local.hasModel(present, embedding)) {
      problems.push(t('models.project.noEmbedding', embeddingUrl, embedding, embeddingKey, configSource(settings, embeddingKey),
        present.map(name => name.replace(/:latest$/, '')).join(', ') || '-'));
    }
  }
  return problems;
}

module.exports = {
  resolvePlaceholder, configValue, configSource, parseJdbcUrl, projectSettings, sameServer, embeddingServer, modelSettingProblems,
};
