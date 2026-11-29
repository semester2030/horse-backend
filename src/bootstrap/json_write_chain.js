'use strict';

function createJsonWriteChain() {
  const jsonChains = new Map();
  function withJsonWrite(key, fn) {
    const name = String(key || 'store');
    const prev = jsonChains.get(name) || Promise.resolve();
    const run = prev.then(fn, fn);
    jsonChains.set(name, run.then(() => {}, () => {}));
    return run;
  }
  return { withJsonWrite };
}

module.exports = { createJsonWriteChain };
