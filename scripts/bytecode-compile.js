// Run by protect.js under Electron (ELECTRON_RUN_AS_NODE), so the V8 bytecode
// it writes is the V8 the packaged app runs. Each argument is a .js file;
// its .jsc is written beside it.
const bytenode = require('bytenode');

(async () => {
  for (const filename of process.argv.slice(2)) {
    await bytenode.compileFile({ filename, output: filename.replace(/\.js$/, '.jsc'), compileAsModule: true });
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
