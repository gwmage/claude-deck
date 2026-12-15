'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { launchCommand, modesFor, continueCommand, freshCommand, switchCommand } = require('./renderer/commands');
const id = '12345678-1234-1234-1234-123456789abc';
const codex = (command) => ({ program: 'codex', command });

test('new session modes use the selected CLI syntax', () => {
  assert.deepEqual(modesFor('codex').map(m => m.flag), ['', 'resume --last', 'resume']);
  assert.deepEqual(modesFor('claude').map(m => m.flag), ['', '--continue', '--resume']);
});

test('Codex restarts preserve config and never repeat resume', () => {
  const args = ' -c model_reasoning_effort=high --sandbox workspace-write';
  for (const mode of ['', ' resume', ' resume --last', ' --continue', ' --resume']) {
    const tab = codex('codex' + mode + args);
    assert.equal(continueCommand(tab), 'codex resume --last' + args);
    assert.equal(freshCommand(tab), 'codex' + args);
  }
});

test('explicit Codex ID stays pinned until a fresh start', () => {
  const tab = codex('codex resume ' + id + ' --all');
  assert.equal(continueCommand(tab), tab.command);
  assert.equal(freshCommand(tab), 'codex');
});

test('switching providers clears incompatible options', () => {
  const tab = { program: 'claude', command: 'claude --resume ' + id + ' --model opus' };
  assert.equal(switchCommand(tab, 'codex', true), 'codex resume --last');
  assert.equal(switchCommand(tab, 'codex', false), 'codex');
  assert.equal(switchCommand(codex('codex -c key=value'), 'claude', true), 'claude --continue');
  assert.equal(switchCommand(tab, 'claude-glm', true), tab.command.replace('claude', 'claude-glm'));
  assert.equal(continueCommand({ program: null, command: 'npm start' }), 'npm start');
});

test('local and SSH Codex bypass the daemon without changing saved commands', () => {
  for (const args of ['', ' resume', ' resume --last', ' resume ' + id, ' fork ' + id + ' -c key=value']) {
    const command = 'codex' + args;
    const tab = { ...codex(command), hostId: 'local' };
    const launch = launchCommand(tab, command);
    assert.equal(launch, 'codex --no-daemon' + args);
    assert.equal(launchCommand(tab, launch), launch);
    assert.equal(tab.command, command);
    assert.equal(launchCommand({ ...tab, hostId: 'ubuntu' }, command), launch);
  }
});

test('remote tmux restarts preserve Codex options and explicit daemon flags', () => {
  const tab = { ...codex('codex resume ' + id + ' --approve-for-me'), hostId: 'ubuntu', tmux: 'deck-test' };
  assert.equal(launchCommand(tab, continueCommand(tab)), 'codex --no-daemon resume ' + id + ' --approve-for-me');
  assert.equal(launchCommand(tab, freshCommand(tab)), 'codex --no-daemon --approve-for-me');
  assert.equal(launchCommand(tab, 'codex --no-daemon resume'), 'codex --no-daemon resume');
});

test('daemon workaround works with Headroom and legacy favorites and leaves Claude alone', () => {
  const tab = { program: 'codex', hostId: 'local', headroom: true };
  assert.equal(launchCommand(tab, 'codex --continue'), 'headroom wrap codex -- --no-daemon resume --last');
  assert.equal(launchCommand({ ...tab, headroom: false }, 'codex resume --last --no-daemon'), 'codex resume --last --no-daemon');
  assert.equal(launchCommand({ program: 'claude', hostId: 'local' }, 'claude --continue'), 'claude --continue');
});
