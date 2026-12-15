'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const fs = require('node:fs');

// Drive the real IPC handlers without opening network connections or reading a user profile.
async function harness(max = 10) {
  const clients = [], handlers = {}, timers = new Set();
  const ipcMain = { handle: (key, fn) => handlers[key] = fn, on: (key, fn) => handlers[key] = fn };
  const call = (key, ...args) => handlers[key](null, ...args);
  const refused = () => Object.assign(new Error('(SSH) Channel open failure: open failed'), { reason: 1 });
  class Client extends EventEmitter {
    channels = new Set();
    connect() {
      clients.push(this);
      queueMicrotask(() => this.emit('ready'));
    }
    shell(opts, done) {
      if (this.channels.size >= max) return done(refused());
      const ch = new EventEmitter();
      this.channels.add(ch);
      ch.stderr = new EventEmitter();
      ch.writes = [];
      ch.write = text => ch.writes.push(text);
      ch.signal = () => {};
      ch.close = () => {
        if (this.channels.delete(ch)) ch.emit('close');
      };
      done(null, ch);
    }
    sftp(done) {
      this.files = true;
      const sftp = new EventEmitter();
      sftp.realpath = (_, cb) => cb(null, '/test');
      sftp.stat = (_, cb) => cb(null, { mode: 0o040755 });
      done(null, sftp);
    }
    exec(_, done) { done(refused()); }
    end() {
      this.ended = true;
      this.emit('close');
      for (const ch of this.channels) ch.close();
    }
  }
  const mocks = {
    electron: { ipcMain, app: { requestSingleInstanceLock: () => false, quit() {} } },
    ssh2: { Client }, 'node-pty': {},
    fs: { readFileSync: () => '', existsSync: () => false },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./main'), 'utf8'), {
    require: name => mocks[name] || require(name),
    process: { env: {}, argv: [] }, structuredClone, Buffer, __dirname,
    setTimeout(fn, delay) {
      if (delay === 1500) timers.add(fn);
      return fn;
    },
    clearTimeout: fn => timers.delete(fn),
  });
  const { id: hostId } = await call('hosts:add', { host: 'test.invalid' });
  const start = (id, keep = true) => call('session:start', {
    id, hostId, cwd: '/test', command: 'codex --no-daemon', tmux: keep ? 'deck-' + id : null,
    cols: 80, rows: 24, program: 'codex',
  });
  const reconnect = async () => {
    const pending = [...timers];
    timers.clear();
    await Promise.all(pending.map(fn => fn()));
  };
  const shells = () => clients.filter(c => !c.files && !c.ended);
  return { call, clients, start, hostId, shells, reconnect, timers };
}

test('11 concurrent tabs split 6 + 5, and a failed management request leaves them open', async () => {
  const { start, clients, shells, call, hostId } = await harness();
  await Promise.all(Array.from({ length: 11 }, (_, i) => start(i)));
  assert.deepEqual(shells().map(c => c.channels.size), [6, 5]);
  assert.equal(clients.length, 3);
  await assert.rejects(call('tmux:list', hostId), /Channel open failure/);
  assert.deepEqual(shells().map(c => c.channels.size), [6, 5]);
  await call('session:kill', 0);
  await start(11);
  assert.deepEqual(shells().map(c => c.channels.size), [6, 5]);
});

test('a lower server limit opens another connection without disconnecting existing tabs', async () => {
  const { start, shells, call, timers } = await harness(2);
  await Promise.all(Array.from({ length: 5 }, (_, i) => start(i)));
  assert.deepEqual(shells().map(c => c.channels.size), [2, 2, 1]);
  for (let i = 0; i < 5; i++) await call('session:kill', i);
  assert.equal(shells().length, 0);
  assert.equal(timers.size, 0);
});

test('losing one transport leaves the other five tabs untouched while six tmux tabs recover', async () => {
  const { start, shells, reconnect, timers } = await harness();
  await Promise.all(Array.from({ length: 11 }, (_, i) => start(i)));
  const [lost, healthy] = shells();
  const untouched = [...healthy.channels];
  lost.end();
  assert.equal(timers.size, 6);
  await reconnect();
  assert.equal(healthy.ended, undefined);
  assert.ok(untouched.every(ch => healthy.channels.has(ch) && ch.writes.length === 1));
  const channels = shells().flatMap(c => [...c.channels]);
  assert.equal(channels.length, 11);
  assert.equal(channels.filter(ch => ch.writes[0].startsWith('exec tmux attach-session')).length, 6);
});

test('a repeated refusal fails only the new tab and does not retry indefinitely', async () => {
  const { start, shells, clients, timers } = await harness(0);
  await assert.rejects(start('blocked'), /Channel open failure/);
  assert.equal(clients.filter(c => !c.files).length, 2);
  assert.equal(shells().length, 0);
  assert.equal(timers.size, 0);
});

test('only lost tmux channels reattach, without running the original command again', async () => {
  const { start, shells, call, reconnect, timers } = await harness();
  await start('keep');
  await start('cancel');
  await start('plain', false);
  shells()[0].end();
  assert.equal(timers.size, 2);
  await call('session:kill', 'cancel');
  await reconnect();
  assert.equal(shells().length, 1);
  const [stream] = shells()[0].channels;
  assert.deepEqual(stream.writes, ["exec tmux attach-session -t '=deck-keep'\n"]);
  stream.close();
  await Promise.resolve();
  assert.equal(timers.size, 0);
});
