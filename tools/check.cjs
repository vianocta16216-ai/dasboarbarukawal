// Run independent suites in clean processes. Never read a deployment config or user list from the shell.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cwd = path.dirname(__dirname);
const tests = fs.readdirSync(__dirname)
  .filter(name => /^(?:test[-_]|validate-).*\.(?:mjs|py)$/.test(name))
  .sort();
const failed = [];
for (const name of tests) {
  const file = path.join('tools', name);
  const python = name.endsWith('.py');
  const command = python ? (process.platform === 'win32' ? 'python' : 'python3') : process.execPath;
  const args = python ? [file] : ['--no-warnings',file];
  const result = spawnSync(command,args,{ cwd,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024,
    env:{ ...process.env, SETDA_TEST_FIXTURE:'' } });
  if (result.status !== 0) {
    failed.push(name);
    console.error('GAGAL', name, result.error?.message || '', (result.stderr || result.stdout || '').slice(0,900));
  } else {
    console.log('LULUS',name);
    if (name.startsWith('test-dashboard-') || name==='test_durable_drive_queue_concurrency.py') {
      console.log(result.stdout.trim());
    }
  }
}
console.log(tests.length-failed.length,'dari',tests.length,'rangkaian uji lokal lulus.');
if (failed.length || !tests.length) process.exitCode=1;
