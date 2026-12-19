'use strict';

// Preloaded with node -r: makes require('ajv') fail in the process, so a
// module that prefers it takes its own fallback, as on a bare checkout
// without its dependencies installed.
const Module = require('node:module');

const resolve = Module._resolveFilename;
Module._resolveFilename = function withoutAjv(request, ...rest) {
  if (request === 'ajv') {
    const error = new Error("Cannot find module 'ajv' (withheld by the test)");
    error.code = 'MODULE_NOT_FOUND';
    throw error;
  }
  return resolve.call(this, request, ...rest);
};
