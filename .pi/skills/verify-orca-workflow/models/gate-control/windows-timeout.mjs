import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';

const { runGate } = await import(pathToFileURL(process.argv[2]).href);
const gate = new EventEmitter();
const killer = new EventEmitter();
let requested = false;
let completed = false;
gate.pid = 12345;
gate.stdout = new PassThrough();
gate.stderr = new PassThrough();
gate.kill = () => true;
killer.unref = () => {};
Object.defineProperty(process, 'platform', { value: 'win32' });
childProcess.spawn = (command, args) => {
  if (command !== 'taskkill') return gate;
  assert.ok(args.includes('/T') && args.includes(String(gate.pid)));
  requested = true;
  setImmediate(() => gate.emit('close', 0));
  setTimeout(() => {
    completed = true;
    killer.emit('exit', 0);
    killer.emit('close', 0);
  }, 60);
  return killer;
};
syncBuiltinESMExports();
const timeout = setTimeout(() => { throw new Error('Gate did not resolve'); }, 4000);
const result = await runGate({ command: 'probe', timeoutMs: 20 }, process.cwd());
clearTimeout(timeout);
assert.equal(requested, true);
assert.equal(result.passed, false);
assert.equal(result.error?.code, 'ETIMEDOUT');
process.stdout.write(completed ? 'awaited' : 'early');
