#!/usr/bin/env node
'use strict';
// Headless stand-in for the electron shell binary (the CLI accepts
// TERRARIUM_SHELL_BIN — mirrors the TERRARIUM_PICKER_BIN pattern).
// Records the spawned argv (STUB_SHELL_DUMP_ARGS) and exits 0: open()
// spawns detached with stdio ignored, so argv is the observable contract
// (--mg-session / --mg-url / --class).
const fs = require('fs');
if (process.env.STUB_SHELL_DUMP_ARGS) {
  fs.writeFileSync(process.env.STUB_SHELL_DUMP_ARGS, JSON.stringify(process.argv.slice(2)));
}
process.exit(0);
