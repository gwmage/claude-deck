'use strict';

// Run with node_modules/.bin/electron sidebar.test.js. No real sessions or settings.
if (process.type === 'renderer') {
  const noop = () => {};
  const inputs = [];
  require('electron').contextBridge.exposeInMainWorld('deck', {
    input: (id, text) => inputs.push(text),
    takeInputs: () => inputs.splice(0),
    hosts: () => [{ id: 'local', name: 'Local' }],
    getConfig: () => ({ tabs: ['one', 'two'].map(id => ({ id, name: id, hostId: 'local' })) }),
    onData: noop, onExit: noop, onFocusTab: noop, onPrompt: noop,
    resize: noop, setConfig: noop, updateCheck: async () => null,
  });
} else {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  app.whenReady().then(async () => {
    setTimeout(() => { console.error('Sidebar test timed out'); app.exit(1); }, 10000);
    const win = new BrowserWindow({
      show: false, width: 1000, height: 750,
      webPreferences: { preload: __filename, backgroundThrottling: false },
    });
    const wc = win.webContents;
    wc.on('console-message', (details) => {
      if (details.level === 'error') console.error(details.message);
    });
    await win.loadFile('renderer/index.html');
    const run = code => wc.executeJavaScript(code);
    const press = async selector => {
      const point = await run(`(() => {
        const r = document.querySelector('${selector}').getBoundingClientRect();
        return { x: Math.floor(r.left + r.width / 2), y: Math.floor(r.top + r.height / 2) };
      })()`);
      const mouse = type => wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
      await run(`window.pressed = new Promise(resolve => {
        window.addEventListener('mousedown', e => resolve(e.target.closest('.tab')?.dataset.id), { once: true });
      }); void 0`);
      mouse('mouseDown');
      assert.ok(await run('window.pressed'), 'received mousedown on tab');
      // Hidden windows may lack OS focus, so explicitly finish the blur if necessary.
      await run(`document.querySelector('.tab-rename')?.dispatchEvent(new Event('blur'));
        state.tabs[0].busy = true; renderTabs(); void 0`);
      mouse('mouseUp');
      await run('new Promise(resolve => setTimeout(resolve, 50))');
    };
    assert.equal(await run('state.activeId'), 'one');
    await press('[data-id="two"] .tab-name');
    assert.equal(await run('state.activeId'), 'two', 'click during sidebar refresh');
    await run('renameTab(state.tabs[1])');
    await press('[data-id="one"] .tab-name');
    assert.equal(await run('state.activeId'), 'one', 'click while leaving rename field');
    assert.equal(await run('document.querySelector(".tab.active").dataset.id'), 'one');
    await run(`window.original = document.querySelector('.tab.active');
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('pointercancel'));
      state.tabs[0].status = 'running'; renderTabs();`);
    assert.ok(await run('original.isConnected && original.classList.contains("st-busy")'));
    assert.equal(await run('document.querySelector(".tab-rename")'), null);
    await run(`new Promise(resolve => state.tabs[0].term.write('\\x1b]0;Working\\x07', resolve))`);
    assert.ok(await run('original.isConnected && original.textContent.includes("Working")'));
    await run(`state.folders.push({ id: 'f', name: 'Folder', collapsed: true });
      for (const tab of state.tabs) tab.folder = 'f';
      renderTabs();`);
    assert.deepEqual(await run('state.tabs.map(t => t.row.hidden)'), [false, true]);
    await run('state.tabs[1].attention = true; renderTabs()');
    await press('[data-id="two"] .tab-name');
    assert.deepEqual(await run('state.tabs.map(t => t.row.hidden)'), [true, false]);
    console.log('Sidebar clicks passed');
    await testCodexInput(wc, run, assert);
    app.exit(0);
  }).catch(err => { console.error(err); app.exit(1); });
}

async function testCodexInput(wc, run, assert) {
  const command = 'python3 /home/tester/demo/example-123.py';
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  await run(`window.testTab = activeTab();
    Object.assign(testTab, { program: 'codex', command: 'codex', status: 'running' });
    hideOverlay(testTab);
    fitTab(testTab);
    testTab.term.reset();
    testTab.term.focus();`);
  const write = text => run(`new Promise(resolve => testTab.term.write(${JSON.stringify(text)}, resolve))`);
  await write('\x1b[?2004h! ' + command + '\r\nNext paragraph\r\n\u2022 ! ' + command);
  await wait(80);
  const click = async (col, row, expected = command) => {
    const point = await run(`(() => {
      const r = testTab.el.querySelector('.xterm-screen').getBoundingClientRect();
      return { x: Math.floor(r.left + (${col} + 0.5) * r.width / testTab.term.cols),
        y: Math.floor(r.top + (${row} + 0.5) * r.height / testTab.term.rows) };
    })()`);
    wc.sendInputEvent({ type: 'mouseMove', ...point });
    await wait(50);
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    await run('new Promise(resolve => setTimeout(resolve, 80))');
    assert.equal(await run("document.querySelector('.modal textarea')?.value"), expected);
  };
  const ctrlEnter = () => run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))`);
  await run('deck.takeInputs()');
  await ctrlEnter();
  assert.deepEqual(await run('deck.takeInputs()'), ['\x1b[200~\n\x1b[201~']);
  await click(32, 0);
  await run("document.querySelector('.modal textarea').setSelectionRange(7, 7)");
  await ctrlEnter();
  assert.equal(await run("document.querySelector('.modal textarea').value"), command.replace(' ', '\n '));
  assert.deepEqual(await run('deck.takeInputs()'), []);
  await run("document.querySelector('.modal-foot button').click()");
  await click(2, 2);
  await run("document.querySelector('.modal-foot .primary').click()");
  await run('new Promise(resolve => setTimeout(resolve, 350))');
  assert.deepEqual(await run('deck.takeInputs()'), ['!', '\x1b[200~' + command + '\x1b[201~', '\r']);
  const path = command.slice(8);
  const long = command + ' ' + 'x'.repeat(await run('testTab.term.cols'));
  await write('\r\n! python3 \x1b]8;;file://' + path + '\x07' + path + '\x1b]8;;\x07\r\n\r\n! ' + long);
  await click(0, 3);
  await run("document.querySelector('.modal-foot button').click()");
  await click(25, 3);
  await run("document.querySelector('.modal-foot button').click()");
  await click(5, 6, long);
  await run("document.querySelector('.modal-foot button').click()");
  await write('\x1b[?2004l');
  await ctrlEnter();
  assert.deepEqual(await run('deck.takeInputs()'), ['\x1b[13;2u']);
  console.log('Codex command clicks and Ctrl+Enter passed');
}
