import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const server = spawn(process.execPath, ['scripts/qa-local-server.mjs'], { stdio: 'inherit' });
let serverError;
server.on('error', (error) => { serverError = error; });
try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (serverError) throw serverError;
    if (server.exitCode !== null) throw new Error('QA server exited before verification. Ensure port 8790 is free.');
    try { ready = (await fetch('http://127.0.0.1:8790/qa-fixture')).ok; } catch {}
    if (ready) break;
    await delay(250);
  }
  if (!ready) throw new Error('QA server did not become ready.');
  const code = await new Promise((resolve, reject) => {
    const browser = spawn(process.env.PYTHON ?? 'python', ['scripts/qa-beta-regression.py'], { stdio: 'inherit' });
    browser.once('error', reject);
    browser.once('exit', (code) => resolve(code ?? 1));
  });
  process.exitCode = code;
} finally {
  server.kill();
}
