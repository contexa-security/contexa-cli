'use strict';

// Loaded before the CLI (NODE_OPTIONS) by tests that need another model catalog than the one in the program: the changes to its
// `adapter` part are in TEST_MODEL_CATALOG. The program itself has no way to take another catalog.

Object.assign(require('../src/core/model-catalog.json').adapter, JSON.parse(process.env.TEST_MODEL_CATALOG));
