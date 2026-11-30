#!/usr/bin/env node
'use strict';
// Headless stand-in for src/picker.cjs (the CLI accepts TERRARIUM_PICKER_BIN).
// Plays the picker contract: exit 1 with no choice file = cancel;
// STUB_PICK_SCOPE=<label|'null'> writes the choice and exits 0;
// STUB_PICK_EXIT=<n> scripts a picker crash (stderr + that exit code).
const fs = require('fs');
const argv = process.argv.slice(2);
const out = argv[argv.indexOf('--out') + 1];
if (process.env.STUB_PICK_EXIT) {
  console.error('stub picker: scripted failure');
  process.exit(Number(process.env.STUB_PICK_EXIT));
}
const scope = process.env.STUB_PICK_SCOPE;
if (scope === undefined) process.exit(1); // cancel: no file, exit 1
fs.writeFileSync(out, JSON.stringify({ scope: scope === 'null' ? null : scope }));
process.exit(0);
