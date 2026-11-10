#!/usr/bin/env node
// Release builds only: make the JavaScript that ships hard to read.
//
// Zeltro GUI is closed source (Shawn, 2026-09-28). The package is an asar that
// anyone can unpack, so what is inside it is what matters:
//
//   main process   obfuscated, then compiled to V8 bytecode with bytenode.
//                  dist/<name>.js becomes a two-line loader for <name>.jsc.
//   pages          renderer.js and installer.js are obfuscated only. They are
//                  classic scripts whose top-level functions are called by
//                  name from onclick="…" in the HTML, so they must stay real
//                  globals — bytecode loaded through require() would make them
//                  module-local and every button would stop working.
//   i18n.js        shared by both sides (the pages require it), so obfuscated
//                  only, like the pages.
//   element-picker.js  its picker function's SOURCE is injected into the app
//                  preview's page (runPicker.toString()), so it is obfuscated
//                  without the string table: that lives at module level, and
//                  the injected copy would call into nothing. Bytecode would
//                  leave no source to inject at all.
//
// Source maps are deleted, and package.json's build.files keeps src/*.ts out.
//
// Bytecode is tied to the V8 inside this Electron, and to the CPU architecture,
// so it is compiled by Electron itself on the machine that builds the package:
// the Windows installer on the Windows runner, the Linux packages on Linux.
//
// Rewrites dist/ in place. `npm run build-ts` restores a readable dist/ for
// development and the test suite.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const JavaScriptObfuscator = require('javascript-obfuscator');

const DIST = path.join(__dirname, '..', 'dist');
const MAIN_PROCESS = ['main', 'wsl', 'userdata', 'branding', 'license', 'services', 'telemetry', 'openrouter', 'github'];
const PAGES = ['renderer', 'installer', 'i18n'];
const INJECTED = ['element-picker'];

const common = {
  compact: true,
  identifierNamesGenerator: 'hexadecimal',
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  splitStrings: true,
  splitStringsChunkLength: 8,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.25,
  // Off: they add size and runtime cost for little, and selfDefending breaks
  // code that is later compiled to bytecode.
  deadCodeInjection: false,
  selfDefending: false,
  debugProtection: false,
  // Never: the pages' top-level functions are called by name from the HTML, the
  // suite's window.__hooks by name from tests, and module exports by name.
  renameGlobals: false,
  renameProperties: false,
  transformObjectKeys: false,
  sourceMap: false
};

function obfuscate(name, target, extra = {}) {
  const file = path.join(DIST, `${name}.js`);
  const code = fs.readFileSync(file, 'utf8');
  const out = JavaScriptObfuscator.obfuscate(code, { ...common, target, ...extra }).getObfuscatedCode();
  fs.writeFileSync(file, out);
  console.log(`obfuscated  dist/${name}.js  (${Math.round(code.length / 1024)} → ${Math.round(out.length / 1024)} KB)`);
}

function main() {
  if (!fs.existsSync(path.join(DIST, 'main.js'))) {
    console.error('No dist/main.js. Run `npm run build-ts` first.');
    process.exit(1);
  }
  if (fs.readFileSync(path.join(DIST, 'main.js'), 'utf8').includes("require('bytenode')")) {
    console.error('dist/ is already protected. Run `npm run build-ts` to rebuild it first.');
    process.exit(1);
  }

  for (const f of fs.readdirSync(DIST)) {
    if (f.endsWith('.map') || f.endsWith('.jsc')) fs.rmSync(path.join(DIST, f));
  }

  for (const name of PAGES) obfuscate(name, 'browser');
  for (const name of INJECTED) obfuscate(name, 'node', { stringArray: false, splitStrings: false });
  for (const name of MAIN_PROCESS) obfuscate(name, 'node');

  // Compiled by Electron, so the bytecode matches the V8 it will run on.
  const electron = require('electron');   // the binary's path, from the npm package
  const compile = spawnSync(electron, [path.join(__dirname, 'bytecode-compile.js'), ...MAIN_PROCESS.map((n) => path.join(DIST, `${n}.js`))], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  });
  if (compile.status !== 0) {
    console.error('Bytecode compilation failed.');
    process.exit(1);
  }

  for (const name of MAIN_PROCESS) {
    fs.writeFileSync(path.join(DIST, `${name}.js`),
      `'use strict';\nrequire('bytenode');\nmodule.exports = require('./${name}.jsc');\n`);
    console.log(`bytecode    dist/${name}.jsc`);
  }
}

main();
