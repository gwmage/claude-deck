'use strict';

// Reserve capacity before awaiting authentication so simultaneous restores
// cannot all choose the same connection. File operations use a separate client.
function createShellPool(connect, limit = 6) {
  const slots = new Set();
  const hostLimits = new Map();
  let stopped = false;

  function reserve(hostId) {
    if (stopped) throw new Error('SSH 연결을 종료하는 중입니다');
    const capacity = hostLimits.get(hostId) || limit;
    let slot = [...slots].find(s => s.hostId === hostId && !s.full && s.count < capacity);
    if (!slot) {
      const entry = connect(hostId);
      slot = { hostId, entry, count: 0, active: 0, full: false };
      slots.add(slot);
      entry.client.once('close', () => slots.delete(slot));
      entry.ready.catch(() => slots.delete(slot));
    }
    slot.count++;
    return slot;
  }

  function release(slot) {
    // Finish all channel close listeners before shutting down an idle transport.
    if (--slot.count === 0 && slots.delete(slot)) queueMicrotask(() => slot.entry.client.end());
  }

  async function open(hostId, cols, rows, retry = true) {
    const slot = reserve(hostId);
    const { entry } = slot;
    try {
      await entry.ready;
      if (stopped) throw new Error('SSH 연결을 종료하는 중입니다');
      const stream = await new Promise((resolve, reject) => {
        entry.client.shell({ term: 'xterm-256color', cols, rows }, (err, channel) => {
          if (err) return reject(err);
          slot.active++;
          channel.once('close', () => {
            slot.active--;
            slot.full = false;
            release(slot);
          });
          resolve(channel);
        });
      });
      return { stream, entry };
    } catch (err) {
      // Some hosts allow fewer channels. Never end a client with other users.
      const refused = /channel open failure/i.test(err.message);
      if (refused) {
        slot.full = true;
        if (slot.active) hostLimits.set(hostId, Math.min(slot.active, hostLimits.get(hostId) || limit));
      }
      release(slot);
      if (retry && refused) return open(hostId, cols, rows, false);
      throw err;
    }
  }

  function close() {
    stopped = true;
    for (const { entry } of slots) entry.client.end();
    slots.clear();
  }

  return { open, close };
}

module.exports = { createShellPool };
