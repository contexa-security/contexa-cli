'use strict';

const SUPPORTED = ['en', 'ko'];
const DEFAULT_LOCALE = 'en';

let currentLocale = DEFAULT_LOCALE;
// The command a message tells to run again: `contexa init`, unless another command does its work through init.
let currentCommand = 'contexa init';

// Use require() so that esbuild inlines JSON bundles into the SEA binary.
// fs.readFileSync against a relative path would break once packaged.
const bundles = {
  en: require('../i18n/en.json'),
  ko: require('../i18n/ko.json'),
};

// Resolve the locale code from an arbitrary tag like "ko-KR.UTF-8" or "en_US".
// Returns null if the input is empty or does not match a supported language.
function resolveTag(tag) {
  if (!tag || typeof tag !== 'string') return null;
  const m = tag.toLowerCase().match(/^([a-z]{2})/);
  if (!m) return null;
  return SUPPORTED.includes(m[1]) ? m[1] : null;
}

// The language of the computer's user interface. A Korean Windows sets none of the LANG variables, so
// without this the CLI spoke English to every Windows user (it reads the same setting the system uses).
function systemLocale() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return null;
  }
}

// Auto-detect from CLI arg, then env vars, then the computer's language. CLI arg wins.
function detectLocale(explicit, system = systemLocale) {
  return resolveTag(explicit)
      || resolveTag(process.env.CONTEXA_LANG)
      || resolveTag(process.env.LC_ALL)
      || resolveTag(process.env.LANG)
      || resolveTag(lookup(system))
      || DEFAULT_LOCALE;
}

// A computer whose language cannot be read is not an error: the CLI speaks English then.
function lookup(read) {
  try {
    return read();
  } catch {
    return null;
  }
}

function setLocale(code) {
  currentLocale = SUPPORTED.includes(code) ? code : DEFAULT_LOCALE;
  return currentLocale;
}

function getLocale() {
  return currentLocale;
}

function setCommand(command) {
  currentCommand = command;
}

// Translate a key with optional positional arguments; {command} is the command to run again.
// Falls back to English bundle, then to the key itself - never throws.
function t(key, ...args) {
  const bundle = bundles[currentLocale] || bundles[DEFAULT_LOCALE];
  let value = bundle[key];
  if (value === undefined) value = bundles[DEFAULT_LOCALE][key];
  if (value === undefined) return key;
  return args.reduce((acc, arg, i) => acc.split(`{${i}}`).join(String(arg)), value.split('{command}').join(currentCommand));
}

function formatError(error, fallbackCode = 'UNEXPECTED_ERROR') {
  const code = error && error.code ? String(error.code) : fallbackCode;
  if (error && error.messageKey) {
    const args = Array.isArray(error.messageArgs) ? error.messageArgs : [];
    return `${code} ${t(error.messageKey, ...args)}`;
  }
  // Keep the underlying cause: a bare "operation failed" leaves the user nothing to act on.
  const cause = error && error.message ? String(error.message).trim() : '';
  return cause
    ? `${code} ${t('common.unexpectedError')}\n    ${cause}`
    : `${code} ${t('common.unexpectedError')}`;
}

module.exports = {
  detectLocale,
  setLocale,
  getLocale,
  setCommand,
  t,
  formatError,
  SUPPORTED,
  DEFAULT_LOCALE,
};
