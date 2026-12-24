'use strict';

// An error of the `contexa model` commands: a code for scripts and a message of the i18n bundles.
function modelError(code, key, ...args) {
  const error = new Error(`${code} ${args.join(' ')}`.trim());
  error.code = code;
  error.messageKey = key;
  error.messageArgs = args;
  return error;
}

module.exports = { modelError };
