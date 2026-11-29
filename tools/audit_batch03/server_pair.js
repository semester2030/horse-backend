'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');

async function startInstance(sourceDir, outputDir, name, envExtra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b03-server-'));
  fs.copyFileSync(path.join(sourceDir, 'store.json'), path.join(dir, 'store.json'));
  const log = fs.openSync(path.join(outputDir, `${name}.log`), 'w');
  const child = fork(path.join(__dirname, 'server_process.js'), [], {
    env: { ...process.env, BATCH03_DATA_DIR: dir, PORT: '0', HOST: '127.0.0.1', ...envExtra },
    stdio: ['ignore', log, log, 'ipc'],
  });
  fs.closeSync(log);
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) { cleanup(); return; }
    await new Promise(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      if (child.connected) child.send({ type: 'stop' }); else child.kill('SIGTERM');
    });
    cleanup();
  }
  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Audit child readiness timeout')), 20000);
      function fail(error) { clearTimeout(timer); reject(error); }
      child.once('error', fail);
      child.once('exit', code => fail(new Error(`Audit child exited ${code}`)));
      child.on('message', message => {
        if (message?.type === 'ready') { clearTimeout(timer); resolve(message); }
        else if (message?.type === 'error') fail(new Error(message.code || 'Audit child failed'));
      });
    });
    return { ...ready, close };
  } catch (error) { await close(); throw error; }
}

async function startServerPair(sourceDir, outputDir) {
  const instances = [];
  try {
    instances.push(await startInstance(sourceDir, outputDir, 'server-a'));
    instances.push(await startInstance(sourceDir, outputDir, 'server-b'));
    if (instances[0].pid === instances[1].pid || instances[0].port === instances[1].port) throw new Error('Two independent servers required');
    return { instances, async close() { await Promise.all(instances.map(instance => instance.close())); } };
  } catch (error) { await Promise.all(instances.map(instance => instance.close())); throw error; }
}

module.exports = { startServerPair, startInstance };
