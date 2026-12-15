'use strict';
/* global Terminal, FitAddon, Unicode11Addon, marked, deck, HEADROOM_TOOLS, headroomOn, launchCommand, modesFor, isAgent, continueCommand, freshCommand, switchCommand */

// ───────────────────────── helpers ─────────────────────────
const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : String(kid));
  return el;
}
const cleanErr = (err) => String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const basename = (p) => p.split(/[\\/]/).filter(Boolean).pop() || p;
const joinPath = (dir, name, sep) => (dir.endsWith(sep) ? dir + name : dir + sep + name);
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function timeAgo(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ───────────────────────── state ─────────────────────────
const state = {
  hosts: [],
  tabs: [],
  folders: [],
  activeId: null,
  settings: { fontSize: 14, localShell: 'auto', notify: true, programs: ['claude', 'codex'], copyOnSelect: true, appMouse: false, hideDiffSidebar: true },
  favorites: [],
  recentPaths: {},
  filePanel: { open: false, mode: 'recent' },
};
const tabById = (id) => state.tabs.find((t) => t.id === id);
const activeTab = () => tabById(state.activeId);
const hostById = (id) => state.hosts.find((x) => x.id === id) || { id, name: id.replace(/^\w+:/, ''), kind: 'ssh' };
const isRemote = (tab) => tab.hostId !== 'local';

// Claude Code and tmux ask the terminal for full mouse reporting, and then a drag pans their UI instead
// of selecting text. Unless the user hands the mouse over, drop those requests before xterm sees them.
const ESC = String.fromCharCode(27);
// built without backslash escapes on purpose: [[] is a literal '[', [?] a literal '?'
const MOUSE_MODE_RE = new RegExp(ESC + '[[][?](?:1000|1001|1002|1003|1005|1006|1015|1016)[hl]', 'g');
const PARTIAL_ESC_RE = new RegExp(ESC + '(?:[[][?]?[0-9;]*)?$');
const MOUSE_OFF = ESC + '[?1000l' + ESC + '[?1002l' + ESC + '[?1003l' + ESC + '[?1006l';
function filterMouseModes(tab, data) {
  if (state.settings.appMouse) return data;
  data = (tab.escTail || '') + data;
  tab.escTail = '';
  const partial = data.match(PARTIAL_ESC_RE); // an escape sequence split across chunks: hold it back
  if (partial) {
    tab.escTail = partial[0];
    data = data.slice(0, data.length - partial[0].length);
  }
  return data.replace(MOUSE_MODE_RE, (seq) => {
    const on = seq.endsWith('h');
    if (/100[0123]/.test(seq)) tab.mouseWanted = on; // the app wants mouse reports; we answer only for the wheel
    if (/1006/.test(seq)) tab.mouseSgr = on;
    return '';
  });
}

// The app (Claude Code, tmux) scrolls its own view from wheel reports. We keep button events for text
// selection, but hand the wheel over, so scrolling moves the conversation instead of the input history.
function forwardWheel(tab, ev) {
  const screen = tab.term.element && tab.term.element.querySelector('.xterm-screen');
  if (!screen || tab.status !== 'running') return false;
  const rect = screen.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const col = Math.min(tab.term.cols, Math.max(1, Math.floor(((ev.clientX - rect.left) / rect.width) * tab.term.cols) + 1));
  const row = Math.min(tab.term.rows, Math.max(1, Math.floor(((ev.clientY - rect.top) / rect.height) * tab.term.rows) + 1));
  const report = wheelReport(tab, tab.mouseSgr, ev.deltaY, ev.deltaMode, col, row);
  if (report) deck.input(tab.id, report);
  return true;
}

// A trackpad or a "smooth scroll" mouse fires many wheel events per gesture, each with a small
// deltaY. Flooring every single one up to at least 1 line (as a plain mouse's one notch would need)
// made scrolling wildly fast on those devices. Instead accumulate fractional lines per tab and only
// emit once they add up to a whole line, so a precision device scrolls proportionally to its input.
function wheelReport(tab, sgr, deltaY, deltaMode, col, row) {
  const button = deltaY < 0 ? 64 : 65; // 64 = wheel up, 65 = wheel down
  const dir = deltaY < 0 ? -1 : 1;
  if (tab.wheelDir !== dir) tab.wheelRemainder = 0; // direction flipped: drop the stale carry
  tab.wheelDir = dir;
  const lines = (tab.wheelRemainder || 0) + (deltaMode === 1 ? Math.abs(deltaY) : Math.abs(deltaY) / 30);
  const count = Math.min(5, Math.floor(lines));
  tab.wheelRemainder = lines - count;
  let out = '';
  for (let i = 0; i < count; i++) {
    out += sgr
      ? ESC + '[<' + button + ';' + col + ';' + row + 'M'
      : ESC + '[M' + String.fromCharCode(32 + button, 32 + col, 32 + row);
  }
  return out;
}

const THEME = {
  background: '#16171c',
  foreground: '#e4e4e7',
  cursor: '#d97757',
  cursorAccent: '#16171c',
  selectionBackground: '#d9775750',
  black: '#1d1f24', red: '#ff6b6b', green: '#98c379', yellow: '#e5c07b',
  blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#dcdfe4',
  brightBlack: '#5c6370', brightRed: '#ff8787', brightGreen: '#b5e08a', brightYellow: '#f0d08a',
  brightBlue: '#82c0ff', brightMagenta: '#d7a0ec', brightCyan: '#7fd0da', brightWhite: '#ffffff',
};
const FONT = '"Cascadia Mono", "D2Coding", Consolas, "Malgun Gothic", monospace';

// A tab runs either an agent program (claude, claude-glm, ...) followed by flags, or an arbitrary command.
const programs = () => (state.settings.programs?.length ? state.settings.programs : ['claude', 'codex']);
function inferProgram(cmd) {
  if (!cmd) return null;
  const known = [...new Set([...programs(), 'claude', 'codex'])].sort((a, b) => b.length - a.length);
  return known.find((p) => cmd === p || cmd.startsWith(p + ' ')) || null;
}
const tmuxNameFor = (cwd) =>
  'deck-' + ((basename(cwd || '') || '').replace(/[^\w-]/g, '').slice(0, 24) || 'session') + '-' + Math.random().toString(36).slice(2, 6);
// Claude tabs record their conversation id (SessionStart hook, see main.js), so restarting resumes this tab's own
// conversation; a bare --continue would pick whichever conversation in the folder was used last.
const tracksSession = (tab, command) => /^claude\b/.test(tab.program || '') && (command === tab.program || command.startsWith(tab.program + ' '));
async function trackedCommand(tab, command) {
  const { settingsArg, sessionId } = await deck.trackSession({ hostId: tab.hostId, tabId: tab.id });
  let rest = command.slice(tab.program.length);
  if (sessionId) rest = rest.replace(/\s(--continue|-c|--resume\s+[0-9a-f-]{36})(?=\s|$)/, ' --resume ' + sessionId);
  return `${tab.program} --settings ${settingsArg}${rest}`;
}
// ───────────────────────── terminal tabs ─────────────────────────
function defaultName(hostId, cwd) {
  return uniqueName(cwd && cwd !== '~' ? basename(cwd) : hostId === 'local' ? '홈' : hostById(hostId).name);
}

function uniqueName(base) {
  const taken = new Set(state.tabs.map((t) => t.name));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base} ${i}`)) i++;
  return `${base} ${i}`;
}

function createTab(opts, { activate: doActivate = true } = {}) {
  const tab = {
    id: opts.id || crypto.randomUUID(),
    name: opts.name || defaultName(opts.hostId, opts.cwd),
    hostId: opts.hostId,
    cwd: opts.cwd || '~',
    command: opts.command ?? 'claude',
    program: opts.program !== undefined ? opts.program : inferProgram(opts.command ?? 'claude'),
    tmux: opts.tmux || null,
    headroom: !!opts.headroom,
    folder: opts.folder || null,
    status: 'new',
    title: '',
    attention: false,
    busy: false,
    lastData: 0,
    busySince: 0,
    startedAt: Date.now(),
    recentFiles: null,
    knownFiles: null,
  };
  const wrap = h('div', { class: 'term-wrap' });
  const host = h('div', { class: 'term-host' });
  wrap.append(host);
  $('#terms').append(wrap);
  tab.el = wrap;

  const term = new Terminal({
    allowProposedApi: true,
    fontFamily: FONT,
    fontSize: state.settings.fontSize,
    lineHeight: 1.12,
    cursorBlink: true,
    scrollback: 20000,
    theme: THEME,
    minimumContrastRatio: 1,
    windowsPty: isRemote(tab) ? undefined : { backend: 'conpty', buildNumber: 26200 },
    // hyperlinks the program prints itself (OSC 8, as Claude Code does for URLs and files): without a handler xterm
    // shows a "could potentially be dangerous" confirm and then fails to open a window, so open them like typed links
    linkHandler: { allowNonHttpProtocols: true, activate: (ev, uri) => {
      if (!ev.defaultPrevented) openOscLink(tab, uri);
    } },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon.Unicode11Addon());
  term.unicode.activeVersion = '11';
  tab.term = term;
  tab.fit = fit;

  state.tabs.push(tab);
  if (doActivate) setActive(tab.id);
  term.open(host);
  // WebGL 렌더러(GPU 가속)는 장시간 켜두면 글리프 아틀라스가 오염돼 글자가 픽셀 단위로 깨지는
  // xterm.js의 알려진 문제가 있어 끄고 기본(캔버스) 렌더러를 쓴다.
  registerFileLinks(tab);
  registerCommandHover(tab, host);

  term.onData((d) => {
    if (tab.status === 'running') deck.input(tab.id, d);
  });
  term.onResize(({ cols, rows }) => deck.resize(tab.id, cols, rows));
  term.onTitleChange((t) => {
    // ignore shell titles like "C:\WINDOWS\System32\cmd.exe"; keep Claude's task titles
    tab.title = /[\\/]|\.exe\b/i.test(t) ? '' : t.replace(/^[^\p{L}\p{N}]+/u, '').trim();
    if (tab.subtitle) tab.subtitle.textContent = tabSubtitle(tab);
    if (tab.id === state.activeId) updateTopbar();
  });
  term.attachCustomWheelEventHandler((ev) => {
    if (state.settings.appMouse || !tab.mouseWanted) return true; // let xterm scroll its own buffer
    return !forwardWheel(tab, ev);
  });
  term.onBell(() => flagAttention(tab, '벨'));
  term.onSelectionChange(() => {
    if (state.settings.copyOnSelect && term.hasSelection()) deck.clipWrite(term.getSelection()).catch(() => {});
  });
  const oscNotify = (data) => {
    if (/^4;/.test(data)) return true; // progress sequences
    const body = data.split(';').filter(Boolean).pop() || '알림';
    flagAttention(tab, body);
    return true;
  };
  term.parser.registerOscHandler(9, oscNotify);
  term.parser.registerOscHandler(777, oscNotify);
  host.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (term.hasSelection()) copyFromTab(tab);
    else pasteInto(tab);
  });

  if (opts.paused) {
    tab.status = 'paused';
    term.write('\x1b[90m이전에 열려 있던 세션입니다.\x1b[0m\r\n');
    showOverlay(tab);
  } else {
    requestAnimationFrame(() => startTab(tab));
  }
  persistTabs();
  renderTabs();
  updateTopbar();
  return tab;
}

function fitTab(tab) {
  if (!tab || !tab.el.classList.contains('active')) return;
  try {
    tab.fit.fit();
  } catch {}
}

function setActive(id) {
  const tab = tabById(id);
  if (!tab) return;
  state.activeId = id;
  for (const t of state.tabs) t.el.classList.toggle('active', t.id === id);
  tab.attention = false;
  requestAnimationFrame(() => {
    fitTab(tab);
    if (!document.querySelector('.modal-back')) tab.term.focus();
  });
  deck.setConfig({ activeTab: id });
  renderTabs();
  updateTopbar();
  renderFilePanel();
}

async function startTab(tab, command = tab.command) {
  hideOverlay(tab);
  tab.status = 'connecting';
  tab.busy = false;
  renderTabs();
  fitTab(tab);
  if (isRemote(tab)) tab.term.write(`\x1b[90m● ${hostById(tab.hostId).name} 연결 중…\x1b[0m\r\n`);
  tab.startedAt = Date.now();
  tab.recentFiles = null;
  tab.knownFiles = null;
  try {
    if (tracksSession(tab, command)) command = await trackedCommand(tab, command);
    const res = await deck.start({
      id: tab.id,
      hostId: tab.hostId,
      cwd: tab.cwd,
      program: tab.program,
      command: launchCommand(tab, command),
      tmux: tab.tmux,
      cols: tab.term.cols,
      rows: tab.term.rows,
    });
    tab.resolvedCwd = res?.cwd || null;
    tab.status = 'running';
  } catch (err) {
    tab.status = 'error';
    tab.term.write(`\r\n\x1b[31m✖ ${cleanErr(err)}\x1b[0m\r\n`);
    showOverlay(tab);
  }
  renderTabs();
  updateTopbar();
  if (tab.id === state.activeId) renderFilePanel();
}

async function restartTab(tab, command, { keepServerSession = false } = {}) {
  await deck.kill(tab.id);
  if (tab.tmux && !keepServerSession) await deck.tmuxKill({ hostId: tab.hostId, name: tab.tmux }).catch(() => {});
  tab.term.reset();
  startTab(tab, command);
}

// move a plain remote tab into tmux: same conversation (--resume id / --continue) relaunched inside a new tmux session
async function convertToKeep(t) {
  const ok = await confirmModal({
    title: '세션 보존으로 전환',
    message:
      '"' + t.name + '" 대화를 서버의 tmux 안에서 다시 띄웁니다.\n' +
      (t.program === 'codex' ? 'Codex는 이 폴더의 최근 대화 또는 지정한 ID로 재개합니다. ' : '') + '진행 중인 응답은 끊깁니다.\n' +
      '전환 후에는 창을 닫거나 컴퓨터를 꺼도 서버에서 계속 돌아갑니다.',
    okLabel: '전환',
  });
  if (!ok) return;
  t.tmux = tmuxNameFor(t.cwd);
  persistTabs();
  renderTabs();
  restartTab(t, continueCommand(t), { keepServerSession: true });
}

// turn the Headroom wrap on or off for a tab: the program has to be relaunched, so the conversation is continued
async function toggleHeadroom(t) {
  const on = !t.headroom;
  const ok = await confirmModal({
    title: on ? 'Headroom 적용' : 'Headroom 해제',
    message:
      '"' + t.name + '" 세션을 ' + (on ? 'Headroom 프록시를 거치도록' : 'Headroom 없이') + ' 다시 시작합니다.\n' +
      (t.program === 'codex' ? 'Codex는 이 폴더의 최근 대화 또는 지정한 ID로 재개합니다. ' : '') + '진행 중인 응답은 끊깁니다.' +
      (on ? '\n' + (isRemote(t) ? '서버' : '이 컴퓨터') + '에 headroom이 설치되어 있어야 합니다.' : ''),
    okLabel: on ? '적용' : '해제',
  });
  if (!ok) return;
  t.headroom = on;
  persistTabs();
  renderTabs();
  restartTab(t, continueCommand(t));
}

// attach to the tab's tmux session if it is still alive; otherwise start it again, continuing the conversation
function reconnectTab(tab) {
  restartTab(tab, continueCommand(tab), { keepServerSession: true });
}

// what the primary overlay button does: reattach a kept session, continue an agent's conversation, or rerun the command
function resumeTab(tab) {
  if (tab.tmux) return reconnectTab(tab);
  if (isAgent(tab)) return restartTab(tab, continueCommand(tab));
  return restartTab(tab);
}

// tabs left over from the last run (after a reboot or app restart): start them all, a little apart so
// SSH logins and Claude launches don't all hit at once; the active tab goes first
const pausedTabs = () => state.tabs.filter((t) => t.status === 'paused');
async function resumeAllTabs() {
  const list = pausedTabs().sort((a, b) => (b.id === state.activeId) - (a.id === state.activeId));
  for (const t of list) {
    if (t.status !== 'paused' || !state.tabs.includes(t)) continue;
    resumeTab(t);
    await new Promise((r) => setTimeout(r, 400));
  }
}

async function closeTab(tab, { confirm = true } = {}) {
  const alive = tab.status === 'running' || tab.status === 'connecting';
  let killServer = false;
  if (tab.tmux) {
    const choice = await choiceModal({
      title: '보존 세션 닫기',
      message:
        '"' + tab.name + '"은 서버의 tmux 세션(' + tab.tmux + ')에서 돌고 있습니다.\n' +
        '연결만 끊으면 프로그램은 서버에서 계속 실행되고, 새 세션 창에서 다시 붙을 수 있습니다.',
      choices: [
        { value: 'kill', label: '서버 세션까지 종료', danger: true },
        { value: 'detach', label: '연결만 끊기', primary: true },
      ],
    });
    if (!choice) return;
    killServer = choice === 'kill';
  } else if (alive && confirm) {
    const ok = await confirmModal({
      title: '세션을 닫을까요?',
      message: '"' + tab.name + '" 세션이 실행 중입니다.\n닫으면 이 세션의 프로그램이 종료됩니다.',
      okLabel: '세션 닫기',
      danger: true,
    });
    if (!ok) return;
  }
  await deck.kill(tab.id);
  deck.forgetSession({ hostId: tab.hostId, tabId: tab.id }).catch(() => {});
  if (killServer) {
    await deck.tmuxKill({ hostId: tab.hostId, name: tab.tmux }).catch((err) => toast('서버 세션 종료 실패: ' + cleanErr(err), { error: true }));
  }
  const idx = state.tabs.indexOf(tab);
  state.tabs.splice(idx, 1);
  tab.term.dispose();
  tab.el.remove();
  if (state.activeId === tab.id) {
    const next = state.tabs[Math.min(idx, state.tabs.length - 1)];
    state.activeId = null;
    if (next) setActive(next.id);
  }
  persistTabs();
  renderTabs();
  updateTopbar();
  renderFilePanel();
}

function persistTabs() {
  deck.setConfig({
    tabs: state.tabs.map((t) => ({ id: t.id, name: t.name, hostId: t.hostId, cwd: t.cwd, command: t.command, program: t.program, tmux: t.tmux, headroom: t.headroom, folder: folderOf(t) })),
  });
}

function flagAttention(tab, reason) {
  const unseen = tab.id !== state.activeId || !document.hasFocus();
  if (!unseen) return;
  tab.attention = true;
  renderTabs();
  if (state.settings.notify && !document.hasFocus()) {
    deck.notify({ title: `${tab.name}`, body: reason || '확인이 필요합니다', tabId: tab.id });
  }
}

// ── overlay for paused / exited / error tabs
function showOverlay(tab) {
  hideOverlay(tab);
  const agent = isAgent(tab);
  const msg = (tab.tmux
    ? { paused: '<b>보존된 세션</b> · 서버에서 계속 실행 중일 수 있습니다', exited: '<b>연결 끊김</b> · 서버의 세션은 살아 있을 수 있습니다', error: '<b>연결하지 못했습니다</b>' }
    : { paused: '<b>이전 세션</b> · 다시 열까요?', exited: '<b>세션 종료됨</b>', error: '<b>시작하지 못했습니다</b>' })[tab.status] || '';
  const btns = [];
  if (tab.tmux) {
    btns.push(h('button', { class: 'primary', onclick: () => reconnectTab(tab) }, '다시 연결'));
    if (agent) btns.push(h('button', { class: 'btn', title: '서버의 세션을 끝내고 새로 시작', onclick: () => restartTab(tab, freshCommand(tab)) }, '새 대화로 시작'));
  } else if (agent) {
    btns.push(h('button', { class: 'primary', onclick: () => restartTab(tab, continueCommand(tab)) }, '이어서 시작'));
    btns.push(h('button', { class: 'btn', onclick: () => restartTab(tab, freshCommand(tab)) }, '새 대화로 시작'));
  } else {
    btns.push(h('button', { class: 'primary', onclick: () => restartTab(tab) }, '다시 시작'));
  }
  if (tab.status === 'paused' && pausedTabs().length > 1) {
    btns.push(h('button', { class: 'btn', title: '이전에 열려 있던 세션을 한꺼번에 다시 엽니다', onclick: () => resumeAllTabs() }, '모두 이어서 시작'));
  }
  btns.push(h('button', { class: 'btn', onclick: () => closeTab(tab, { confirm: false }) }, '탭 닫기'));
  tab.overlay = h('div', { class: 'overlay' }, h('div', { class: 'overlay-msg', html: msg }), h('div', { class: 'btns' }, btns));
  tab.el.append(tab.overlay);
}
function hideOverlay(tab) {
  tab.overlay?.remove();
  tab.overlay = null;
}

// ── session events from main
deck.onData((id, data) => {
  const tab = tabById(id);
  if (!tab) return;
  tab.term.write(filterMouseModes(tab, data));
  const now = Date.now();
  if (!tab.busy) {
    tab.busy = true;
    tab.busySince = now;
    renderTabs();
  }
  tab.lastData = now;
});
deck.onReconnecting((id, reconnecting) => {
  const tab = tabById(id);
  if (!tab) return;
  tab.status = reconnecting ? 'connecting' : 'running';
  tab.busy = false;
  if (reconnecting) tab.term.write('\r\n── SSH 연결이 끊겼습니다. tmux에 다시 연결합니다… ──\r\n');
  renderTabs();
  updateTopbar();
});
deck.onExit((id, code) => {
  const tab = tabById(id);
  if (!tab) return;
  tab.status = 'exited';
  tab.busy = false;
  tab.term.write(`\r\n\x1b[90m── 세션 종료${code != null ? ` (코드 ${code})` : ''} ──\x1b[0m\r\n`);
  showOverlay(tab);
  renderTabs();
  updateTopbar();
});
deck.onFocusTab((id) => tabById(id) && setActive(id));

// busy → idle transitions: Claude streams output while it works and goes quiet when it waits for you
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const tab of state.tabs) {
    if (!tab.busy || now - tab.lastData < 2500) continue;
    tab.busy = false;
    changed = true;
    if (tab.status === 'running' && tab.lastData - tab.busySince > 8000) {
      flagAttention(tab, `응답 완료${tab.title ? ' · ' + tab.title : ''}`);
    }
  }
  if (changed) renderTabs();
}, 1000);

window.addEventListener('focus', () => {
  const tab = activeTab();
  if (tab?.attention) {
    tab.attention = false;
    renderTabs();
  }
});

// ───────────────────────── file links inside the terminal ─────────────────────────
const KNOWN_EXT = new Set(
  ('md markdown mdx html htm pdf png jpg jpeg gif webp svg bmp ico txt log csv tsv json jsonl yaml yml toml ini env xml ' +
    'js mjs cjs ts tsx jsx py rb go rs java kt swift c h cc cpp hpp cs php sh bash zsh ps1 bat cmd sql css scss less vue svelte ' +
    'prisma graphql proto dockerfile docx doc xlsx xls pptx ppt hwp hwpx zip tar gz mp4 webm mov mp3 wav m4a ipynb lock conf cfg').split(' ')
);
const PATH_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w.@+\-가-힣]+[\\/])*[\w@+\-가-힣][\w.@+\-가-힣]*\.[A-Za-z0-9]{1,8}(?![\w가-힣])/g;

const URL_RE = /https?:\/\/[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/gi;
const BOX_RE = /[─-╿]/;
const SOFT_WRAP_SLACK = 3;
const MAX_LINK_ROWS = 30;

// The text of the logical line that buffer row `y` (1-based) belongs to, plus the cell each character sits in.
// isWrapped is not reliable: ConPTY re-emits a wrapped line as separate rows, and apps like Claude break long
// tokens themselves and indent the continuation. So a row filled to the right edge is treated as continuing.
function logicalLine(term, y, commandOnly = false) {
  const buf = term.buffer.active;
  const nc = buf.getNullCell();
  const cache = new Map();
  const read = (row) => {
    if (cache.has(row)) return cache.get(row);
    const line = row >= 0 ? buf.getLine(row) : undefined;
    let info = null;
    if (line) {
      info = { cells: [], first: -1, last: -1, endCol: 0, wrapped: line.isWrapped };
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x, nc);
        if (!cell) continue;
        const w = cell.getWidth();
        if (w === 0) continue;
        const ch = cell.getChars() || ' ';
        info.cells.push({ ch, x: x + 1, w });
        if (ch !== ' ') {
          if (info.first < 0) info.first = info.cells.length - 1;
          info.last = info.cells.length - 1;
          info.endCol = x + w;
        }
      }
    }
    cache.set(row, info);
    return info;
  };
  // a hard break lands exactly on the wrap width, so a row shorter than its neighbours was broken at a space instead
  const filled = (row) => {
    const a = read(row);
    if (!a || a.last < 0 || a.endCol < term.cols - SOFT_WRAP_SLACK || BOX_RE.test(a.cells[a.last].ch)) return false;
    for (let r = row - 2; r <= row + 2; r++) {
      const n = read(r);
      if (n && n.last >= 0 && n.endCol > a.endCol && !BOX_RE.test(n.cells[n.last].ch)) return false;
    }
    return true;
  };
  // 'hard' = terminal wrap, 'soft' = app wrap, false = separate lines
  const joins = (row) => {
    const b = read(row + 1);
    if (!b) return false;
    if (commandOnly && CODEX_BANG_START.test(buf.getLine(row + 1).translateToString(true))) return false;
    if (b.wrapped) return 'hard';
    if (commandOnly) return false;
    return b.first >= 0 && !BOX_RE.test(b.cells[b.first].ch) && filled(row) ? 'soft' : false;
  };

  let start = y - 1;
  let end = y - 1;
  while (start > 0 && y - 1 - start <= MAX_LINK_ROWS && joins(start - 1)) start--;
  while (end - (y - 1) <= MAX_LINK_ROWS && joins(end)) end++;
  if (end - start > MAX_LINK_ROWS) return null;

  let text = '';
  const pos = [];
  for (let row = start; row <= end; row++) {
    const info = read(row);
    if (!info) continue;
    // a deeper indent is the app's continuation indent; a single leading space is a real one the wrap landed on
    const from = row > start && joins(row - 1) === 'soft' && info.first !== 1 ? info.first : 0;
    const to = row < end && joins(row) === 'soft' ? info.last : info.cells.length - 1;
    for (let i = from; i <= to; i++) {
      const c = info.cells[i];
      for (let k = 0; k < c.ch.length; k++) pos.push({ x: c.x, y: row + 1, w: c.w });
      text += c.ch;
    }
  }
  return { text, pos };
}

function openOscLink(tab, uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return;
  }
  if (/^(https?|mailto):$/.test(u.protocol)) return deck.openUrl(uri);
  if (u.protocol === 'file:') {
    let p = decodeURIComponent(u.pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1); // file:///C:/x -> C:/x
    return openFile(tab, p, '');
  }
}

// Codex may prefix a reply with a bullet. Only use the displayed command line,
// including wrapped cells, so the following explanation never enters the prompt.
const CODEX_BANG_START = /^[\s│┃└─]*(?:[•●›❯*-]\s*)?`?!(?![!=\[])\s*\S/u;
const BANG_START = /^(\s*)!(?![!=\[])\s*\S/u;
function codexBangAt(term, y) {
  const line = logicalLine(term, y, true);
  if (!line || !CODEX_BANG_START.test(line.text)) return null;
  const start = line.text.indexOf('!');
  let label = line.text.slice(start).trimEnd();
  if (line.text[start - 1] === '`' && label.endsWith('`')) label = label.slice(0, -1);
  const command = label.slice(1).trim();
  if (!command) return null;
  const a = line.pos[start], b = line.pos[start + label.length - 1];
  return { command, left: a.y === y ? a.x - 1 : 0, right: b.y === y ? b.x + b.w - 1 : term.cols };
}

// xterm caches links by row. tmux can repaint a row under a stationary pointer,
// and an embedded file link can take priority over the entire command.
function registerCommandHover(tab, host) {
  const term = tab.term;
  const screen = host.querySelector('.xterm-screen');
  const mark = h('div', { class: 'command-hover', hidden: true });
  screen.append(mark);
  let pointer, pressed, cachedRow, cachedBang;
  function update() {
    const hit = locate();
    host.classList.toggle('over-command', !!hit);
    mark.hidden = !hit;
    return hit;
  }
  function locate() {
    if (!pointer || tab.program !== 'codex' || tab.status !== 'running' || tab.id !== state.activeId) return;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const w = rect.width / term.cols, h = rect.height / term.rows;
    const col = Math.floor((pointer.x - rect.left) / w), row = Math.floor((pointer.y - rect.top) / h);
    if (row < 0 || row >= term.rows || col < 0 || col >= term.cols) return;
    const y = term.buffer.active.viewportY + row + 1;
    if (cachedRow !== y) {
      cachedRow = y;
      cachedBang = codexBangAt(term, y);
    }
    const bang = cachedBang;
    if (!bang || col < bang.left || col >= bang.right) return;
    Object.assign(mark.style, { left: bang.left * w + 'px', top: row * h + 'px',
      width: (bang.right - bang.left) * w + 'px', height: h + 'px' });
    return bang.command;
  }
  function track(e) {
    pointer = { x: e.clientX, y: e.clientY };
    return update();
  }
  host.addEventListener('mousemove', track, true);
  host.addEventListener('mouseleave', () => { pressed = pointer = null; update(); });
  function refresh() {
    cachedRow = null;
    if (pointer) update();
  }
  term.onWriteParsed(refresh);
  term.onScroll(refresh);
  term.onResize(refresh);
  host.addEventListener('mousedown', e => {
    pressed = e.button === 0 && !e.shiftKey ? track(e) : null;
  }, true);
  host.addEventListener('mouseup', e => {
    const command = pressed;
    pressed = null;
    cachedRow = null;
    if (!command || e.button !== 0 || track(e) !== command || term.hasSelection()) return;
    // Suppress the nested file link but let xterm finish its selection on mouseup.
    e.preventDefault();
    runBangModal(tab, command);
  }, true);
}

const SHIFT_LEFT = '\x1b[1;2D';
const ALT_UP = '\x1b[1;3A';
const ANSWER_HINT = /^(shift\+(?:←|left)|alt\+(?:↑|up))\s+to answer$/i;

function codexQuestionKey(term, y, label) {
  // The question count sits immediately above Codex's shortcut hint.
  const hint = /^\?\s+\d+\s+questions?$/i.test(label)
    ? term.buffer.active.getLine(y)?.translateToString(true).trim()
    : label;
  if (!hint || !ANSWER_HINT.test(hint)) return null;
  return /^alt/i.test(hint) ? ALT_UP : SHIFT_LEFT;
}

function registerFileLinks(tab) {
  const term = tab.term;
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const line = logicalLine(term, y);
      if (!line) return callback(undefined);
      const { text, pos } = line;
      const links = [];
      const add = (idx, s, activate) => {
        const a = pos[idx];
        const b = pos[idx + s.length - 1];
        if (!a || !b) return;
        links.push({
          range: { start: { x: a.x, y: a.y }, end: { x: b.x + b.w - 1, y: b.y } },
          text: s,
          decorations: { pointerCursor: true, underline: true },
          activate,
        });
      };
      // Overlapping file links would otherwise suppress the command link.
      if (tab.program === 'codex') {
        const label = text.trim();
        const questionKey = codexQuestionKey(term, y, label);
        if (questionKey) {
          add(text.indexOf(label), label, () => {
            if (tab.status !== 'running' || tab.id !== state.activeId) return;
            term.focus();
            deck.input(tab.id, questionKey);
          });
          return callback(links);
        }
        if (codexBangAt(term, y)) return callback(undefined);
      } else {
        const row = term.buffer.active.getLine(y - 1);
        if (row && !row.isWrapped && BANG_START.test(row.translateToString(true))) return callback(undefined);
      }
      const urls = [];
      let m;
      URL_RE.lastIndex = 0;
      while ((m = URL_RE.exec(text))) {
        urls.push([m.index, m.index + m[0].length]);
        add(m.index, m[0], (_ev, t) => deck.openUrl(t));
      }
      PATH_RE.lastIndex = 0;
      while ((m = PATH_RE.exec(text))) {
        const s = m[0];
        const idx = m.index;
        if (urls.some(([a, b]) => idx < b && idx + s.length > a)) continue;
        const prev = text[idx - 1] || ' ';
        if (/[:/\\\w.]/.test(prev)) continue;
        const ext = s.split('.').pop().toLowerCase();
        const hasSep = /[\\/]/.test(s);
        if (!/[a-z]/i.test(ext)) continue;
        if (!KNOWN_EXT.has(ext) && (!hasSep || /^[\w-]+\.(com|net|org|io|ai|kr|dev|app|co)\b/i.test(s))) continue;
        add(idx, s, (_ev, t) => openFile(tab, t));
      }
      callback(links.length ? links : undefined);
    },
  });
  // Claude hands over commands to run yourself as "! <command>"; clicking the "!" line types it back in.
  term.registerLinkProvider({
    provideLinks(y, callback) {
      if (tab.program === 'codex') return callback(undefined);
      const line = term.buffer.active.getLine(y - 1);
      const text = line && !line.isWrapped ? line.translateToString(true) : '';
      const m = BANG_START.exec(text);
      if (!m) return callback(undefined);
      callback([{
        range: { start: { x: m[1].length + 1, y }, end: { x: text.length, y } },
        text,
        decorations: { pointerCursor: true, underline: true },
        activate: () => runBangModal(tab, bangCommand(term, y)),
      }]);
    },
  });
}

// The command starting at row `y` (1-based): following rows up to a blank line, a box border or a new bullet.
// Each row break is one of: a long token cut at the right edge (glued back), a wrap at a space (joined with a
// space), or a real newline in a multi-line command. A wrap only happens when the next word did not fit, so if it
// would have fit on the row, the break was a newline. A trailing "\" is always one. Widths are in screen cells,
// since Korean takes two.
function bangCommand(term, y) {
  const buf = term.buffer.active;
  const nc = buf.getNullCell();
  const rowText = (r) => buf.getLine(r)?.translateToString(true) ?? '';
  const endCol = (line) => {
    for (let x = line.length - 1; x >= 0; x--) {
      const cell = line.getCell(x, nc);
      if (cell && cell.getWidth() && (cell.getChars() || ' ') !== ' ') return x + cell.getWidth();
    }
    return 0;
  };
  // cells taken by the first word of a row: the row's cells up to the first space after its indent
  // (the second half of a wide character is an empty zero-width cell, not a space)
  const blank = (line, x) => {
    const cell = line.getCell(x, nc);
    return !cell || (cell.getWidth() !== 0 && (cell.getChars() || ' ') === ' ');
  };
  const firstWordCells = (line) => {
    let x = 0;
    while (x < line.length && blank(line, x)) x++;
    const from = x;
    while (x < line.length && !blank(line, x)) x++;
    return x - from;
  };
  const first = rowText(y - 1);
  const base = first.length - first.trimStart().length;
  const rows = [{ raw: first, line: buf.getLine(y - 1) }];
  for (let r = y; r < y + MAX_LINK_ROWS; r++) {
    const line = buf.getLine(r);
    if (!line) break;
    const raw = rowText(r);
    const t = raw.trim();
    if (!t || BOX_RE.test(t[0]) || /^[⏺●❯✻✶]/.test(t) || BANG_START.test(t)) break;
    rows.push({ raw, line });
  }
  rows.forEach((x) => (x.end = endCol(x.line)));
  // Claude's wrap width is unknown, so the widest row stands in for it (erring toward joining). A block whose rows all
  // stay well short of the edge was never wrapped, so every break in it is a newline.
  const widest = Math.max(...rows.map((x) => x.end));
  const width = widest < term.cols * 0.6 ? Infinity : widest;
  let cmd = first.trimStart().replace(/^!\s*/, '');
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const { raw, line } = rows[i];
    if (line.isWrapped) cmd += raw;
    else if (prev.end >= term.cols - SOFT_WRAP_SLACK) cmd += raw.trimStart();
    else if (/\\$/.test(prev.raw) || prev.end + 1 + firstWordCells(line) <= width) cmd += '\n' + raw.slice(Math.min(base, raw.length - raw.trimStart().length));
    else cmd += ' ' + raw.trim();
  }
  return cmd.trim();
}

function runBangModal(tab, cmd) {
  if (tab.status !== 'running') return toast('세션이 실행 중이 아닙니다', { error: true });
  const ta = h('textarea', { rows: Math.min(14, Math.max(3, cmd.split('\n').reduce((n, l) => n + Math.ceil((l.length + 1) / 90), 0))), spellcheck: 'false' });
  ta.value = cmd;
  const agent = isAgent(tab);
  const send = (enter) => {
    const c = ta.value.trim();
    m.close();
    if (!c) return;
    // in Claude the leading "!" switches the prompt to bash mode, so it goes in as a keystroke before the paste
    if (agent) deck.input(tab.id, '!');
    setTimeout(() => {
      tab.term.paste(c);
      if (enter) setTimeout(() => deck.input(tab.id, '\r'), 150);
      tab.term.focus();
    }, agent ? 80 : 0);
  };
  const codex = tab.program === 'codex';
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.ctrlKey) {
      e.preventDefault();
      if (codex) ta.setRangeText('\n', ta.selectionStart, ta.selectionEnd, 'end');
      else send(true);
    }
  });
  const m = openModal({
    title: '명령 실행',
    body: h('div', {},
      h('div', { class: 'prompt-msg' }, agent ? '입력창에 ! 명령으로 넣습니다. 내용을 확인하고 필요하면 고치세요.' : '터미널에 입력합니다. 내용을 확인하고 필요하면 고치세요.'),
      h('div', { class: 'field' }, ta)),
    actions: [
      { label: '취소', onClick: () => m.close() },
      { label: '입력만', onClick: () => send(false) },
      { label: codex ? '실행' : '실행 (Ctrl+Enter)', primary: true, onClick: () => send(true) },
    ],
  });
  setTimeout(() => ta.focus(), 0);
}

// ───────────────────────── paste / drop ─────────────────────────
function quoteFor(tab, p) {
  if (!/[\s'"()&;]/.test(p)) return p;
  return isRemote(tab) ? `'${p.replace(/'/g, `'\\''`)}'` : `"${p}"`;
}

async function pastePaths(tab, localPaths) {
  let paths = localPaths;
  if (isRemote(tab)) {
    const t = toast(`서버로 업로드 중… (${localPaths.length}개)`, { sticky: true });
    try {
      paths = await deck.upload({ hostId: tab.hostId, files: localPaths });
    } catch (err) {
      toast(`업로드 실패: ${cleanErr(err)}`, { error: true });
      return;
    } finally {
      t.close();
    }
  }
  tab.term.paste(paths.map((p) => quoteFor(tab, p)).join(' ') + ' ');
  tab.term.focus();
}

function copyFromTab(tab) {
  if (!tab?.term.hasSelection()) return false;
  const text = tab.term.getSelection();
  deck.clipWrite(text).then(
    () => {
      tab.term.clearSelection();
      toast(`복사했습니다 (${text.length}자)`);
    },
    (err) => toast('복사하지 못했습니다: ' + cleanErr(err), { error: true })
  );
  return true;
}

// Everything the clipboard can hand us: text, an image, or file paths.
let awaitingPaste = false;
let emptyClipToast = null;
// One toast at a time, however often paste is pressed (key repeat on Ctrl+V).
function toastEmptyClipboard() {
  emptyClipToast?.close();
  emptyClipToast = toast('붙여넣을 내용이 없습니다');
}
async function handleClipboardData(tab, dt) {
  // A paste event that pasteInto() asked the main process for. If it carries nothing either, the
  // clipboard is empty: stop here, since going back to pasteInto() would request another paste
  // event and loop forever.
  const fromMain = awaitingPaste;
  awaitingPaste = false;
  if (!dt) return fromMain ? toastEmptyClipboard() : pasteInto(tab);
  const text = dt.getData('text/plain');
  if (text) {
    if (tab.status === 'running') {
      tab.term.paste(text);
      tab.term.focus();
    }
    return;
  }
  const items = [...(dt.items || [])];
  const imgItem = items.find((i) => i.kind === 'file' && i.type.startsWith('image/'));
  const file = imgItem?.getAsFile();
  if (file) {
    const asPath = deck.pathForFile(file);
    return asPath ? pastePaths(tab, [asPath]) : pasteImageFile(tab, file);
  }
  const paths = [...(dt.files || [])].map((f) => deck.pathForFile(f)).filter(Boolean);
  if (paths.length) return pastePaths(tab, paths);
  return fromMain ? toastEmptyClipboard() : pasteInto(tab);
}

async function pasteImageFile(tab, file) {
  if (tab.status !== 'running') return toast('세션이 실행 중이 아닙니다', { error: true });
  const t = toast(isRemote(tab) ? '이미지를 서버로 올리는 중…' : '이미지 저장 중…', { sticky: true });
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ext = (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
    const p = await deck.clipSaveImage({ hostId: tab.hostId, bytes, ext });
    if (p) {
      tab.term.paste(quoteFor(tab, p) + ' ');
      tab.term.focus();
    }
  } catch (err) {
    toast('이미지 붙여넣기 실패: ' + cleanErr(err), { error: true });
  } finally {
    t.close();
  }
}

// Ctrl+V, right click, Shift+Insert all land here. Text and file paths come straight from the main
// process; if the clipboard holds neither, it is probably an image, and only Electron's paste command
// can hand us the bytes (this build's clipboard module has no readImage).
async function pasteInto(tab) {
  if (!tab) return;
  if (tab.status !== 'running') return toast('세션이 실행 중이 아닙니다', { error: true });
  tab.term.focus();
  let clip = { text: '', files: [] };
  try {
    clip = await deck.clipRead();
  } catch (err) {
    toast('클립보드를 읽지 못했습니다: ' + cleanErr(err), { error: true });
  }
  if (clip.text) {
    tab.term.paste(clip.text);
    return;
  }
  if (clip.files?.length) return pastePaths(tab, clip.files);
  awaitingPaste = true;
  try {
    await deck.pasteFromMain();
  } catch (err) {
    awaitingPaste = false;
    return toast('붙여넣기 실패: ' + cleanErr(err), { error: true });
  }
  setTimeout(() => {
    if (!awaitingPaste) return;
    awaitingPaste = false;
    toastEmptyClipboard();
  }, 600);
}

const termsEl = $('#terms');
termsEl.addEventListener('copy', (e) => {
  const tab = activeTab();
  if (!tab || !tab.term.hasSelection()) return;
  e.clipboardData?.setData('text/plain', tab.term.getSelection());
  e.preventDefault();
  e.stopPropagation();
}, true);
termsEl.addEventListener('paste', (e) => {
  const tab = activeTab();
  if (!tab) return;
  e.preventDefault();
  e.stopPropagation();
  handleClipboardData(tab, e.clipboardData);
}, true);
termsEl.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (dragItem) return; // a sidebar tab being reordered, not a file
  termsEl.classList.add('drop');
});
termsEl.addEventListener('dragleave', (e) => {
  if (!termsEl.contains(e.relatedTarget)) termsEl.classList.remove('drop');
});
termsEl.addEventListener('drop', (e) => {
  e.preventDefault();
  termsEl.classList.remove('drop');
  const tab = activeTab();
  if (!tab || tab.status !== 'running') return;
  const files = [...e.dataTransfer.files].map((f) => deck.pathForFile(f)).filter(Boolean);
  if (files.length) pastePaths(tab, files);
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

// ───────────────────────── keyboard ─────────────────────────
window.addEventListener(
  'keydown',
  (e) => {
    const modalOpen = !!document.querySelector('.modal-back');
    const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    // layout independent: with the Korean IME on, e.key arrives as a Hangul jamo (Ctrl+V → 'ㅍ')
    const isKey = (ch) => e.code === 'Key' + ch.toUpperCase() || key === ch;
    const tab = activeTab();
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === 'F12') return stop(), deck.devtools();
    if (modalOpen) return;

    if (ctrl && e.shiftKey && isKey('t')) return stop(), newSessionModal();
    if (ctrl && e.shiftKey && isKey('w')) return stop(), tab && closeTab(tab);
    if (ctrl && e.shiftKey && isKey('e')) return stop(), toggleFilePanel();
    if (ctrl && e.key === 'Tab') {
      stop();
      if (!state.tabs.length) return;
      const i = state.tabs.indexOf(tab);
      const n = state.tabs.length;
      return setActive(state.tabs[(i + (e.shiftKey ? n - 1 : 1)) % n].id);
    }
    if (ctrl && !e.shiftKey && /^[1-9]$/.test(e.key)) {
      const t = state.tabs[Number(e.key) - 1];
      if (t) return stop(), setActive(t.id);
    }
    if (ctrl && (e.key === '=' || e.key === '+')) return stop(), setFontSize(state.settings.fontSize + 1);
    if (ctrl && e.key === '-') return stop(), setFontSize(state.settings.fontSize - 1);
    if (ctrl && e.key === '0') return stop(), setFontSize(14);

    // only step aside for the app's own inputs; xterm's hidden textarea is not one of them
    const inAppInput = !!e.target.closest?.('input, select, textarea') && !e.target.closest?.('.xterm');
    if (!tab || inAppInput) return;
    // Keep Codex's queue shortcuts working when a sidebar button still has focus.
    if (tab.program === 'codex' && tab.status === 'running' && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      const left = e.shiftKey && !e.altKey && e.key === 'ArrowLeft';
      const up = e.altKey && !e.shiftKey && e.key === 'ArrowUp';
      if (left || up) {
        stop();
        tab.term.focus();
        deck.input(tab.id, left ? SHIFT_LEFT : ALT_UP);
        return;
      }
    }
    if (ctrl && isKey('c') && (e.shiftKey || tab.term.hasSelection())) {
      stop();
      copyFromTab(tab);
      return;
    }
    if (ctrl && e.key === 'Insert') return stop(), copyFromTab(tab);
    if ((ctrl && isKey('v')) || (e.shiftKey && e.key === 'Insert')) {
      stop();
      pasteInto(tab);
      return;
    }
    // Send a literal newline to Codex without generating a submit key.
    if ((e.ctrlKey || e.shiftKey) && !e.altKey && !e.metaKey && (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter')) {
      stop();
      if (tab.status !== 'running') return;
      if (tab.program === 'codex') {
        deck.input(tab.id, tab.term.modes.bracketedPasteMode ? '\x1b[200~\n\x1b[201~' : '\x1b[13;2u');
      } else deck.input(tab.id, '\n');
    }
  },
  true
);

function setFontSize(n) {
  n = Math.max(9, Math.min(28, n));
  state.settings.fontSize = n;
  for (const t of state.tabs) t.term.options.fontSize = n;
  fitTab(activeTab());
  deck.setConfig({ settings: state.settings });
}

new ResizeObserver(() => {
  clearTimeout(window.__fitT);
  window.__fitT = setTimeout(() => fitTab(activeTab()), 30);
}).observe(termsEl);

// ───────────────────────── sidebar ─────────────────────────
function tabStateClass(t) {
  if (t.status === 'running') return t.attention ? 'attention' : t.busy ? 'busy' : 'idle';
  return t.status;
}
const STATUS_LABEL = {
  idle: '입력 대기', busy: '작업 중', attention: '확인 필요', connecting: '연결 중', new: '시작 중',
  exited: '종료됨', paused: '일시정지', error: '오류',
};
function shortPath(p) {
  if (!p) return '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? '…/' + parts.slice(-2).join('/') : p;
}

// ── folders: user groups shown above the loose tabs, which stay grouped by host
const folderById = (id) => state.folders.find((f) => f.id === id);
const folderOf = (t) => (t.folder && folderById(t.folder) ? t.folder : null);
function persistFolders() {
  deck.setConfig({ folders: state.folders.map(({ id, name, collapsed }) => ({ id, name, collapsed: !!collapsed })) });
}

// Folders first in their own order, then loose tabs by host. state.tabs is kept in this order, so Ctrl+1…9,
// Ctrl+Tab and the ^N labels follow what the sidebar shows.
function sidebarGroups() {
  const folders = state.folders.map((folder) => ({ folder, tabs: [] }));
  const hosts = new Map();
  for (const t of state.tabs) {
    const f = folderOf(t);
    if (f) folders.find((g) => g.folder.id === f).tabs.push(t);
    else {
      if (!hosts.has(t.hostId)) hosts.set(t.hostId, { hostId: t.hostId, tabs: [] });
      hosts.get(t.hostId).tabs.push(t);
    }
  }
  return [...folders, ...hosts.values()];
}

// renders are held while a sidebar item is dragged or renamed (busy/idle changes re-render every second)
let dragItem = null;
let sidebarEditing = false;
let sidebarLayout;

function renderTabs() {
  const groups = sidebarGroups();
  state.tabs.splice(0, state.tabs.length, ...groups.flatMap((g) => g.tabs));
  $('#empty').hidden = state.tabs.length > 0;
  const attention = state.tabs.filter((t) => t.attention).length;
  document.title = attention ? `(${attention}) Claude Deck` : 'Claude Deck';
  if (dragItem || sidebarEditing) return;
  // Keep click targets attached during terminal activity, focus changes and tab selection.
  const layout = JSON.stringify(groups.map(({ folder, hostId, tabs }) => [
    folder ? [folder.id, folder.name, folder.collapsed] : hostId,
    tabs.map(t => [t.id, t.hostId, hostById(t.hostId).name, t.program, t.tmux, headroomOn(t)]),
  ]));
  if (layout === sidebarLayout) {
    for (const t of state.tabs) updateTabItem(t);
    return;
  }
  sidebarLayout = layout;

  const nav = $('#tabs');
  nav.replaceChildren();
  for (const g of groups) {
    const f = g.folder;
    if (f) {
      nav.append(
        h('div', {
          class: `group-title folder${f.collapsed ? ' collapsed' : ''}`,
          draggable: 'true',
          'data-folder': f.id,
          title: `${f.name}\n\n클릭: 접기/펼치기 · 우클릭: 메뉴 · 드래그: 순서 변경`,
          onclick: () => toggleFolder(f),
          oncontextmenu: (e) => {
            e.preventDefault();
            folderMenu(f, e.clientX, e.clientY);
          },
        },
        h('span', { class: 'caret' }, f.collapsed ? '▸' : '▾'),
        h('span', { class: 'gname' }, f.name),
        h('span', { class: 'gcount' }, g.tabs.length),
        h('button', {
          class: 'group-add',
          title: '폴더 메뉴',
          onclick: (e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            folderMenu(f, r.right, r.bottom);
          },
        }, '⋯'))
      );
      const box = h('div', { class: 'folder-tabs', 'data-box': f.id }, g.tabs.map((t) => tabItem(t, true)));
      if (!g.tabs.length) box.append(h('div', { class: 'folder-empty' }, '세션을 여기로 끌어다 놓으세요'));
      nav.append(box);
      continue;
    }
    const host = hostById(g.hostId);
    nav.append(
      h('div', { class: 'group-title', 'data-host': g.hostId },
        h('span', {}, g.hostId === 'local' ? '💻' : '🖥'),
        h('span', { class: 'gname' }, host.name),
        h('button', { class: 'group-add', title: `${host.name}에서 새 세션`, onclick: () => newSessionModal({ hostId: g.hostId }) }, '+')),
      ...g.tabs.map((t) => tabItem(t, false))
    );
  }
}

function tabSubtitle(t) {
  return t.title && t.status === 'running' ? t.title : shortPath(t.cwd);
}

function updateTabItem(t) {
  const st = tabStateClass(t);
  const host = hostById(t.hostId);
  const active = t.id === state.activeId;
  t.row.className = `tab st-${st}${active ? ' active' : ''}`;
  t.row.hidden = !!folderById(t.folder)?.collapsed && !active && !t.attention;
  t.row.title = `${STATUS_LABEL[st] || st}\n${host.name}: ${t.cwd}\n${t.command || '(셸)'}\n\n더블클릭: 이름 변경 · 우클릭: 메뉴 · 드래그: 순서 변경`;
  const name = $('.tab-name', t.row);
  if (name.textContent !== t.name) name.textContent = t.name;
  const subtitle = tabSubtitle(t);
  if (t.subtitle.textContent !== subtitle) t.subtitle.textContent = subtitle;
}

function tabItem(t, inFolder) {
  const idx = state.tabs.indexOf(t);
  const host = hostById(t.hostId);
  t.subtitle = h('span');
  t.row = h('div', {
    draggable: 'true',
    'data-id': t.id,
    onclick: () => setActive(t.id),
    ondblclick: () => renameTab(t),
    oncontextmenu: (e) => {
      e.preventDefault();
      tabMenu(t, e.clientX, e.clientY);
    },
  },
  h('span', { class: 'dot' }),
  h('div', { class: 'tab-text' },
    h('div', { class: 'tab-name' }, t.name),
    h('div', { class: 'tab-sub' }, inFolder && isRemote(t) ? h('span', { class: 'host-tag' }, host.name + ' · ') : null, t.tmux ? h('span', { class: 'keep-tag', title: 'tmux 세션 ' + t.tmux }, '보존 · ') : null, headroomOn(t) ? h('span', { class: 'headroom-tag', title: 'Headroom 프록시를 거쳐 실행' }, 'headroom · ') : null, t.program && t.program !== 'claude' ? h('span', { class: 'prog-tag' }, t.program + ' · ') : null, t.subtitle)),
  idx < 9 ? h('span', { class: 'tab-key' }, `^${idx + 1}`) : null,
  h('button', {
    class: 'tab-more',
    title: '메뉴',
    onclick: (e) => {
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      tabMenu(t, r.right, r.bottom);
    },
  }, '⋯'));
  updateTabItem(t);
  return t.row;
}

// swap a name element for an input; Enter/blur saves, Esc cancels
function editInline(nameEl, value, save) {
  const item = nameEl.closest('[draggable]');
  if (item) item.draggable = false; // a draggable parent would turn text selection into a drag
  sidebarEditing = true;
  const input = h('input', { class: 'tab-rename', value });
  nameEl.replaceChildren(input);
  input.focus();
  input.select();
  let finished = false;
  const done = (ok) => {
    if (finished) return;
    finished = true;
    sidebarEditing = false;
    if (item) item.draggable = true;
    nameEl.textContent = value;
    if (ok && input.value.trim()) save(input.value.trim());
    renderTabs();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') done(true);
    if (e.key === 'Escape') done(false);
  });
  input.addEventListener('blur', () => done(true));
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
}

function renameTab(t) {
  const nameEl = $(`.tab[data-id="${t.id}"] .tab-name`);
  if (!nameEl) return;
  editInline(nameEl, t.name, (name) => {
    t.name = name;
    persistTabs();
    updateTopbar();
  });
}

function renameFolder(f) {
  const nameEl = $(`.group-title[data-folder="${f.id}"] .gname`);
  if (!nameEl) return;
  editInline(nameEl, f.name, (name) => {
    f.name = name;
    persistFolders();
  });
}

async function newFolder(tab) {
  const name = (await promptModal({ title: '새 폴더', message: tab ? `"${tab.name}"을 넣을 폴더 이름` : '폴더 이름', input: 'text', okLabel: '만들기' }) || '').trim();
  if (!name) return null;
  const f = { id: crypto.randomUUID(), name, collapsed: false };
  state.folders.push(f);
  persistFolders();
  if (tab) moveTab(tab, f.id);
  else renderTabs();
  return f;
}

function toggleFolder(f) {
  f.collapsed = !f.collapsed;
  persistFolders();
  renderTabs();
}

async function deleteFolder(f) {
  const n = state.tabs.filter((t) => folderOf(t) === f.id).length;
  if (n) {
    const ok = await confirmModal({
      title: '폴더 삭제',
      message: `"${f.name}" 폴더를 지웁니다.\n안에 있던 세션 ${n}개는 닫히지 않고 서버별 목록으로 돌아갑니다.`,
      okLabel: '폴더 삭제',
      danger: true,
    });
    if (!ok) return;
  }
  state.folders.splice(state.folders.indexOf(f), 1);
  for (const t of state.tabs) if (t.folder === f.id) t.folder = null;
  persistFolders();
  renderTabs();
  persistTabs();
}

function folderMenu(f, x, y) {
  showMenu(x, y, [
    { label: '이 폴더에 새 세션', onClick: () => newSessionModal({ folder: f.id }) },
    { label: '이름 변경', onClick: () => renameFolder(f) },
    { label: f.collapsed ? '펼치기' : '접기', onClick: () => toggleFolder(f) },
    { label: '새 폴더', onClick: () => newFolder() },
    '-',
    { label: '폴더 삭제 (세션은 유지)', danger: true, onClick: () => deleteFolder(f) },
  ]);
}

// Move `tab` into `folder` (null = back with its host's loose tabs), next to `target` or else to the end of that group.
function moveTab(tab, folder, target = null, after = false) {
  state.tabs.splice(state.tabs.indexOf(tab), 1);
  tab.folder = folder;
  let i;
  if (target) i = state.tabs.indexOf(target) + (after ? 1 : 0);
  else {
    const last = state.tabs.findLastIndex((t) => (folder ? folderOf(t) === folder : !folderOf(t) && t.hostId === tab.hostId));
    i = last < 0 ? state.tabs.length : last + 1;
  }
  state.tabs.splice(i, 0, tab);
  renderTabs();
  persistTabs();
}

function moveFolder(f, target, after) {
  state.folders.splice(state.folders.indexOf(f), 1);
  state.folders.splice(target ? state.folders.indexOf(target) + (after ? 1 : 0) : state.folders.length, 0, f);
  persistFolders();
  renderTabs();
  persistTabs();
}

// ── drag to reorder: tabs onto tabs or folder headers, folders onto folder headers
const DROP_CLS = ['drop-before', 'drop-after', 'drop-into'];
function dropTarget(e) {
  const el = e.target.closest?.('.tab, .group-title');
  const lower = !!el && e.clientY > el.getBoundingClientRect().top + el.offsetHeight / 2;
  if (dragItem.kind === 'folder') {
    const f = folderById(dragItem.id);
    const target = el && folderById(el.dataset.folder);
    if (!el) return { apply: () => moveFolder(f, null) };
    if (!target || target === f) return null;
    return { el, cls: lower ? 'drop-after' : 'drop-before', apply: () => moveFolder(f, target, lower) };
  }
  const tab = tabById(dragItem.id);
  const box = e.target.closest?.('.folder-tabs');
  if (!el && box) return { el: box.previousElementSibling, cls: 'drop-into', apply: () => moveTab(tab, box.dataset.box) };
  if (!el) return { apply: () => moveTab(tab, null) }; // empty space below the list: out of any folder
  if (el.dataset.folder) return { el, cls: 'drop-into', apply: () => moveTab(tab, el.dataset.folder) };
  if (el.dataset.host) {
    if (el.dataset.host !== tab.hostId) return null; // loose tabs are grouped by host and can't change it
    const first = state.tabs.find((t) => t !== tab && !folderOf(t) && t.hostId === tab.hostId);
    return { el, cls: 'drop-into', apply: () => moveTab(tab, null, first, false) };
  }
  const target = tabById(el.dataset.id);
  if (!target || target === tab) return null;
  const folder = folderOf(target);
  if (!folder && target.hostId !== tab.hostId) return null;
  return { el, cls: lower ? 'drop-after' : 'drop-before', apply: () => moveTab(tab, folder, target, lower) };
}
function clearDropMarks() {
  for (const el of document.querySelectorAll('#tabs .drop-before, #tabs .drop-after, #tabs .drop-into')) el.classList.remove(...DROP_CLS);
}
const tabsNav = $('#tabs');
tabsNav.addEventListener('dragstart', (e) => {
  const el = e.target.closest?.('[draggable="true"]');
  if (!el) return;
  dragItem = el.dataset.folder ? { kind: 'folder', id: el.dataset.folder } : { kind: 'tab', id: el.dataset.id };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('application/x-deck-' + dragItem.kind, dragItem.id);
  el.classList.add('dragging');
});
tabsNav.addEventListener('dragover', (e) => {
  if (!dragItem) return;
  const t = dropTarget(e);
  clearDropMarks();
  e.preventDefault();
  e.dataTransfer.dropEffect = t ? 'move' : 'none';
  if (t?.el) t.el.classList.add(t.cls);
});
tabsNav.addEventListener('drop', (e) => {
  if (!dragItem) return;
  tabsNav.querySelector('.dragging')?.classList.remove('dragging');
  e.preventDefault();
  const t = dropTarget(e);
  dragItem = null;
  clearDropMarks();
  if (t) t.apply();
  else renderTabs();
});
tabsNav.addEventListener('dragleave', (e) => {
  if (!tabsNav.contains(e.relatedTarget)) clearDropMarks();
});
tabsNav.addEventListener('dragend', () => {
  if (!dragItem) return; // dropped: already rendered
  tabsNav.querySelector('.dragging')?.classList.remove('dragging');
  clearDropMarks();
  dragItem = null;
  renderTabs();
});
tabsNav.addEventListener('contextmenu', (e) => {
  if (e.target.closest('.tab, .group-title')) return;
  e.preventDefault();
  showMenu(e.clientX, e.clientY, [
    { label: '새 세션', sc: 'Ctrl+Shift+T', onClick: () => newSessionModal() },
    { label: '새 폴더', onClick: () => newFolder() },
  ]);
});

function tabMenu(t, x, y) {
  const claude = isAgent(t);
  showMenu(x, y, [
    { label: '이름 변경', onClick: () => renameTab(t) },
    { label: '실행 프로그램 변경…', onClick: () => changeProgramModal(t) },
    t.tmux && { label: '다시 연결 (서버 세션에 붙기)', onClick: () => reconnectTab(t) },
    isRemote(t) && !t.tmux && { label: '세션 보존으로 전환', onClick: () => convertToKeep(t) },
    claude && HEADROOM_TOOLS.has(t.program) && { label: t.headroom ? 'Headroom 해제' : 'Headroom 적용', onClick: () => toggleHeadroom(t) },
    claude && { label: '다시 시작 (이어서)', onClick: () => restartTab(t, continueCommand(t)) },
    claude && { label: '새 대화로 다시 시작', onClick: () => restartTab(t, freshCommand(t)) },
    !claude && { label: '다시 시작', onClick: () => restartTab(t) },
    { label: '같은 위치에 새 세션', onClick: () => createTab({ hostId: t.hostId, cwd: t.cwd, command: freshCommand(t), program: t.program, tmux: t.tmux ? tmuxNameFor(t.cwd) : null, headroom: t.headroom, folder: folderOf(t) }) },
    { label: '빠른 실행에 추가', onClick: () => addFavorite({ name: t.name, hostId: t.hostId, cwd: t.cwd, command: t.command, program: t.program, keep: !!t.tmux, headroom: t.headroom }) },
    { label: '파일 패널', sc: 'Ctrl+Shift+E', onClick: () => { setActive(t.id); state.filePanel.open = true; renderFilePanel(); } },
    '-',
    ...state.folders.filter((f) => f.id !== folderOf(t)).map((f) => ({ label: `📁 ${f.name}(으)로 이동`, onClick: () => moveTab(t, f.id) })),
    { label: '📁 새 폴더로 이동…', onClick: () => newFolder(t) },
    folderOf(t) && { label: '폴더에서 빼기', onClick: () => moveTab(t, null) },
    '-',
    { label: '세션 닫기', sc: 'Ctrl+Shift+W', danger: true, onClick: () => closeTab(t) },
  ]);
}

function renderFavorites() {
  const el = $('#favorites');
  el.replaceChildren();
  if (!state.favorites.length) {
    el.append(h('div', { class: 'side-empty' }, '자주 여는 폴더를 등록해두면 한 번에 켤 수 있습니다. 새 세션 창에서 "빠른 실행에 저장"을 체크하세요.'));
    return;
  }
  state.favorites.forEach((f, i) => {
    el.append(
      h('div', {
        class: 'fav',
        title: `${hostById(f.hostId).name}: ${f.cwd}\n${f.command || '(셸)'}`,
        onclick: () => createTab({ ...f, name: f.name ? uniqueName(f.name) : undefined, tmux: f.keep ? tmuxNameFor(f.cwd) : null }),
        oncontextmenu: (e) => {
          e.preventDefault();
          showMenu(e.clientX, e.clientY, [
            { label: '수정…', onClick: () => editFavoriteModal(i) },
            { label: '삭제', danger: true, onClick: () => removeFavorite(i) },
          ]);
        },
      },
      h('span', { class: 'fav-icon' }, '▶'),
      h('div', { class: 'fav-text' },
        h('div', { class: 'fav-name' }, f.name),
        h('div', { class: 'fav-sub' }, `${hostById(f.hostId).name} · ${shortPath(f.cwd)}`)),
      h('button', {
        class: 'fav-del',
        title: '수정',
        onclick: (e) => {
          e.stopPropagation();
          editFavoriteModal(i);
        },
      }, '✎'),
      h('button', {
        class: 'fav-del',
        title: '삭제',
        onclick: (e) => {
          e.stopPropagation();
          removeFavorite(i);
        },
      }, '✕'))
    );
  });
}

function removeFavorite(i) {
  state.favorites.splice(i, 1);
  deck.setConfig({ favorites: state.favorites });
  renderFavorites();
}

function editFavoriteModal(i) {
  const f = state.favorites[i];
  if (!f) return;
  const nameIn = h('input', { type: 'text', value: f.name || '', placeholder: '비워두면 폴더 이름' });
  const pathIn = h('input', { type: 'text', spellcheck: 'false', value: f.cwd || '~', placeholder: '~ 또는 절대 경로' });
  const cmdIn = h('input', { type: 'text', spellcheck: 'false', value: f.command || '', placeholder: '비워두면 셸' });
  const keepChk = h('input', { type: 'checkbox', checked: !!f.keep });
  const headChk = h('input', { type: 'checkbox', checked: !!f.headroom });
  const headRow = h('div', { class: 'field' }, h('label', { class: 'check' }, headChk, 'Headroom 적용'));
  const syncHead = () => (headRow.hidden = !HEADROOM_TOOLS.has(inferProgram(cmdIn.value.trim())));
  cmdIn.addEventListener('input', syncHead);
  syncHead();
  const browse = async () => {
    const picked = f.hostId === 'local' ? await deck.pickDir({ defaultPath: pathIn.value }) : await dirBrowserModal(f.hostId, pathIn.value);
    if (picked) pathIn.value = picked;
  };
  const save = () => {
    const cwd = pathIn.value.trim() || '~';
    const command = cmdIn.value.trim();
    const program = inferProgram(command);
    state.favorites[i] = {
      ...f,
      name: nameIn.value.trim() || basename(cwd) || f.name,
      cwd,
      command,
      program,
      keep: f.hostId !== 'local' && keepChk.checked,
      headroom: HEADROOM_TOOLS.has(program) && headChk.checked,
    };
    deck.setConfig({ favorites: state.favorites });
    renderFavorites();
    m.close();
  };
  const m = openModal({
    title: '빠른 실행 수정',
    body: h('div', {},
      h('div', { class: 'prompt-msg' }, `어디서: ${hostById(f.hostId).name}`),
      h('div', { class: 'field' }, h('label', {}, '탭 이름'), nameIn),
      h('div', { class: 'field' }, h('label', {}, '폴더'),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, pathIn), h('button', { class: 'btn', onclick: browse }, '찾아보기…'))),
      h('div', { class: 'field' }, h('label', {}, '실행 명령'), cmdIn),
      headRow,
      f.hostId !== 'local' ? h('div', { class: 'field' }, h('label', { class: 'check' }, keepChk, '세션 보존 (서버 tmux에서 실행)')) : null),
    actions: [
      { label: '취소', onClick: () => m.close() },
      { label: '저장', primary: true, onClick: save },
    ],
  });
  setTimeout(() => {
    nameIn.focus();
    nameIn.select();
  }, 0);
}

function addFavorite(f) {
  state.favorites.push({ name: f.name || defaultName(f.hostId, f.cwd), hostId: f.hostId, cwd: f.cwd, command: f.command, program: f.program !== undefined ? f.program : inferProgram(f.command), keep: !!f.keep, headroom: !!f.headroom });
  deck.setConfig({ favorites: state.favorites });
  renderFavorites();
  toast(`빠른 실행에 추가: ${state.favorites.at(-1).name}`);
}

function updateTopbar() {
  const tab = activeTab();
  $('#tb-name').textContent = tab ? tab.name : '';
  $('#tb-path').textContent = tab ? `${hostById(tab.hostId).name}:${tab.resolvedCwd || tab.cwd}` : '';
  $('#tb-path').title = '클릭하면 경로 복사';
  $('#btn-restart').hidden = !tab;
}
$('#tb-path').addEventListener('click', () => {
  const tab = activeTab();
  if (!tab) return;
  deck.clipWrite(tab.resolvedCwd || tab.cwd);
  toast('경로를 복사했습니다');
});
$('#btn-restart').addEventListener('click', () => {
  const tab = activeTab();
  if (!tab) return;
  const r = $('#btn-restart').getBoundingClientRect();
  if (isAgent(tab)) {
    showMenu(r.left, r.bottom + 4, [
      tab.tmux && { label: '다시 연결 (서버 세션에 붙기)', onClick: () => reconnectTab(tab) },
      { label: tab.program === 'codex' ? '이어서 다시 시작 (--no-daemon)' : '이어서 다시 시작 (--continue)', onClick: () => restartTab(tab, continueCommand(tab)) },
      { label: '새 대화로 다시 시작', onClick: () => restartTab(tab, freshCommand(tab)) },
    ]);
  } else restartTab(tab);
});

// ── sidebar width: drag its right edge, double-click the edge to reset
const SIDEBAR_W = 248;
function setSidebarWidth(w, save = false) {
  w = Math.round(Math.max(180, Math.min(560, innerWidth - 360, w)));
  $('#sidebar').style.width = w + 'px';
  if (save) {
    state.settings.sidebarWidth = w;
    deck.setConfig({ settings: state.settings });
  }
}
const grip = $('#sidebar-grip');
grip.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  const startX = e.clientX;
  const startW = $('#sidebar').offsetWidth;
  grip.setPointerCapture(e.pointerId);
  grip.classList.add('dragging');
  const move = (ev) => setSidebarWidth(startW + ev.clientX - startX);
  grip.addEventListener('pointermove', move);
  grip.addEventListener('lostpointercapture', () => {
    grip.removeEventListener('pointermove', move);
    grip.classList.remove('dragging');
    setSidebarWidth($('#sidebar').offsetWidth, true);
  }, { once: true });
});
grip.addEventListener('dblclick', () => setSidebarWidth(SIDEBAR_W, true));

// ───────────────────────── file panel ─────────────────────────
const VIEWABLE = /\.(md|markdown|html?|pdf|png|jpe?g|gif|webp|svg|csv|txt|json|docx|xlsx|pptx|hwpx?|mp4|webm)$/i;
const fileIcon = (name, dir) => {
  if (dir) return '📁';
  const ext = name.split('.').pop().toLowerCase();
  if (/^(png|jpe?g|gif|webp|svg|bmp|ico)$/.test(ext)) return '🖼';
  if (/^(md|markdown|txt|log)$/.test(ext)) return '📝';
  if (/^(html?)$/.test(ext)) return '🌐';
  if (ext === 'pdf') return '📕';
  if (/^(csv|tsv|xlsx?)$/.test(ext)) return '📊';
  if (/^(docx?|hwpx?|pptx?)$/.test(ext)) return '📄';
  if (/^(mp4|webm|mov|mp3|wav|m4a)$/.test(ext)) return '🎞';
  return '·';
};

function toggleFilePanel() {
  state.filePanel.open = !state.filePanel.open;
  renderFilePanel();
}
$('#btn-files').addEventListener('click', toggleFilePanel);
for (const b of document.querySelectorAll('.fp-tabs button')) {
  b.addEventListener('click', () => {
    state.filePanel.mode = b.dataset.mode;
    renderFilePanel();
  });
}
$('#fp-refresh').addEventListener('click', () => {
  const tab = activeTab();
  if (!tab) return;
  if (state.filePanel.mode === 'recent') pollRecent(true);
  else loadBrowse(tab, tab.browsePath || tab.cwd);
});
$('#fp-close').addEventListener('click', () => {
  state.filePanel.open = false;
  renderFilePanel();
});

function renderFilePanel() {
  const fp = $('#filepanel');
  fp.hidden = !state.filePanel.open;
  $('#btn-files').classList.toggle('on', state.filePanel.open);
  for (const b of fp.querySelectorAll('.fp-tabs button')) b.classList.toggle('active', b.dataset.mode === state.filePanel.mode);
  updateFilesBadge();
  if (!state.filePanel.open) return;
  const tab = activeTab();
  if (!tab) {
    $('#fp-path').replaceChildren();
    $('#fp-list').replaceChildren(h('div', { class: 'muted pad' }, '열린 세션이 없습니다'));
    return;
  }
  if (state.filePanel.mode === 'recent') renderRecent(tab);
  else loadBrowse(tab, tab.browsePath || tab.resolvedCwd || tab.cwd);
}

function atButton(tab, fullPath) {
  return h('button', {
    class: 'fat',
    title: '입력창에 @경로로 넣기',
    onclick: (e) => {
      e.stopPropagation();
      const base = tab.resolvedCwd || '';
      let p = fullPath;
      if (base && p.startsWith(base)) p = p.slice(base.length).replace(/^[\\/]/, '');
      if (tab.status === 'running') tab.term.paste(`@${p} `);
      tab.term.focus();
    },
  }, '@');
}

function renderRecent(tab) {
  $('#fp-path').replaceChildren(h('span', {}, '이 세션 시작 후 만들어지거나 바뀐 파일'));
  const list = $('#fp-list');
  const scroll = list.scrollTop;
  list.replaceChildren();
  if (tab.status !== 'running' && !tab.recentFiles) {
    list.append(h('div', { class: 'muted pad' }, '세션이 실행 중일 때 표시됩니다'));
    return;
  }
  if (!tab.recentFiles) {
    list.append(h('div', { class: 'muted pad' }, '확인 중…'));
    pollRecent(true);
    return;
  }
  if (!tab.recentFiles.length) {
    list.append(h('div', { class: 'muted pad' }, '아직 없습니다. 프로그램이 파일을 만들거나 고치면 여기에 뜨고, 새 문서는 알림으로도 알려드립니다.'));
    return;
  }
  for (const f of tab.recentFiles) {
    const name = basename(f.rel || f.path);
    const dir = (f.rel || '').split(/[\\/]/).slice(0, -1).join('/');
    list.append(
      h('div', { class: `frow${Date.now() - f.mtime < 60000 ? ' fresh' : ''}`, title: f.path, onclick: () => openFile(tab, f.path, '') },
        h('span', { class: 'ficon' }, fileIcon(name)),
        h('span', { class: 'fname' }, name, dir ? h('span', { class: 'fdir' }, dir) : null),
        atButton(tab, f.path),
        h('span', { class: 'fmeta' }, timeAgo(f.mtime)))
    );
  }
  list.scrollTop = scroll;
}

async function loadBrowse(tab, dir) {
  const list = $('#fp-list');
  list.replaceChildren(h('div', { class: 'muted pad' }, '불러오는 중…'));
  try {
    const r = await deck.list({ hostId: tab.hostId, dir, base: tab.resolvedCwd || tab.cwd });
    if (state.activeId !== tab.id || state.filePanel.mode !== 'browse') return;
    tab.browsePath = r.path;
    $('#fp-path').replaceChildren(
      r.parent ? h('button', { class: 'up', title: '상위 폴더', onclick: () => loadBrowse(tab, r.parent) }, '↑') : null,
      h('span', {}, r.path)
    );
    list.replaceChildren();
    const entries = [...r.entries].sort((a, b) => (a.name.startsWith('.') - b.name.startsWith('.')) || 0);
    for (const e of entries) {
      const full = joinPath(r.path, e.name, r.sep);
      list.append(
        h('div', {
          class: `frow${e.dir ? ' is-dir' : ''}${e.name.startsWith('.') ? ' dot-entry' : ''}`,
          title: full,
          onclick: () => (e.dir ? loadBrowse(tab, full) : openFile(tab, full, '')),
        },
        h('span', { class: 'ficon' }, fileIcon(e.name, e.dir)),
        h('span', { class: 'fname' }, e.name),
        atButton(tab, full),
        h('span', { class: 'fmeta' }, e.dir ? '' : fmtSize(e.size)))
      );
    }
    if (!entries.length) list.append(h('div', { class: 'muted pad' }, '빈 폴더'));
  } catch (err) {
    list.replaceChildren(h('div', { class: 'error' }, cleanErr(err)));
  }
}

async function pollRecent(force = false) {
  const tab = activeTab();
  if (!tab || tab.status !== 'running' || tab.polling) return;
  if (!force && document.hidden) return;
  tab.polling = true;
  try {
    const files = await deck.recent({ hostId: tab.hostId, dir: tab.resolvedCwd || tab.cwd, sinceMs: tab.startedAt - 60000 });
    const prev = tab.knownFiles;
    tab.knownFiles = new Set(files.map((f) => f.path));
    tab.recentFiles = files;
    if (prev) {
      const fresh = files.filter((f) => !prev.has(f.path) && VIEWABLE.test(f.path));
      tab.unseenFiles = (tab.unseenFiles || 0) + fresh.length;
    }
    if (state.filePanel.open && state.filePanel.mode === 'recent' && state.activeId === tab.id) renderRecent(tab);
    updateFilesBadge();
  } catch {
  } finally {
    tab.polling = false;
  }
}
setInterval(pollRecent, 5000);

// 새 파일은 팝업 대신 📁 파일 버튼의 작은 숫자로만 알린다. '최근 변경'을 보면 사라진다.
function updateFilesBadge() {
  const tab = activeTab();
  if (tab && state.filePanel.open && state.filePanel.mode === 'recent') tab.unseenFiles = 0;
  const n = tab?.unseenFiles || 0;
  const btn = $('#btn-files');
  btn.querySelector('.files-badge')?.remove();
  if (n) btn.append(h('span', { class: 'files-badge', title: `새 파일 ${n}개 · 최근 변경에서 확인` }, n > 99 ? '99+' : String(n)));
}

// ───────────────────────── viewer ─────────────────────────
async function openFile(tab, file, base) {
  const t = toast(`불러오는 중… ${basename(file)}`, { sticky: true });
  try {
    const r = await deck.fetch({ hostId: tab.hostId, file, base: base === '' ? undefined : tab.resolvedCwd || tab.cwd });
    if (r.dir) {
      setActive(tab.id);
      state.filePanel.open = true;
      state.filePanel.mode = 'browse';
      tab.browsePath = r.path;
      renderFilePanel();
      return;
    }
    showViewer(tab, r);
  } catch (err) {
    toast(`열 수 없습니다: ${cleanErr(err)}`, { error: true });
  } finally {
    t.close();
  }
}

const IMG_EXT = /^(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/;
const OFFICE_EXT = /^(docx?|xlsx?|pptx?|hwpx?|zip|7z|rar|exe|msi|dmg)$/;

function parseCsv(text, delim) {
  const rows = [];
  let row = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; if (rows.length > 1000) break; }
    else cur += c;
  }
  if (cur || row.length) rows.push([...row, cur]);
  return rows;
}

function markdownDoc(md, baseUrl) {
  const html = marked.parse(md, { gfm: true, breaks: false });
  return `<!doctype html><html><head><meta charset="utf-8"><base href="${esc(baseUrl)}">
<style>
body{font-family:'Pretendard','Segoe UI','Malgun Gothic',sans-serif;max-width:860px;margin:0 auto;padding:32px 40px 80px;color:#1f2328;line-height:1.7;font-size:15px}
h1,h2,h3{line-height:1.3;margin-top:1.6em}h1{font-size:1.9em;border-bottom:1px solid #eaecef;padding-bottom:.3em}h2{font-size:1.45em;border-bottom:1px solid #eaecef;padding-bottom:.25em}
code{font-family:'Cascadia Mono',Consolas,monospace;background:#f3f4f6;padding:.15em .35em;border-radius:4px;font-size:.88em}
pre{background:#f6f8fa;padding:14px 16px;border-radius:8px;overflow:auto}pre code{background:none;padding:0}
table{border-collapse:collapse;margin:1em 0}td,th{border:1px solid #d0d7de;padding:6px 12px}th{background:#f6f8fa}
blockquote{margin:0;padding:0 1em;color:#57606a;border-left:4px solid #d0d7de}img{max-width:100%}a{color:#0969da}
hr{border:0;border-top:1px solid #d0d7de;margin:2em 0}
</style></head><body>${html}</body></html>`;
}

async function renderViewerBody(r) {
  const ext = r.name.split('.').pop().toLowerCase();
  if (IMG_EXT.test(ext)) return h('img', { src: r.url });
  if (ext === 'pdf') return h('iframe', { class: 'viewer-frame', src: r.url });
  if (/^html?$/.test(ext)) return h('iframe', { class: 'viewer-frame', src: r.url, sandbox: 'allow-scripts' });
  if (/^(mp4|webm|mov)$/.test(ext)) return h('video', { src: r.url, controls: true });
  if (/^(mp3|wav|ogg|m4a)$/.test(ext)) return h('audio', { src: r.url, controls: true });
  if (OFFICE_EXT.test(ext)) {
    return h('div', { class: 'viewer-note' },
      `${r.name} (${fmtSize(r.size)})`, h('br'), '이 형식은 외부 앱에서 열어야 합니다.', h('br'), h('br'),
      h('button', { class: 'primary', onclick: () => deck.openExternal(r.localPath) }, '외부 앱으로 열기'));
  }
  const res = await deck.readText(r.localPath);
  if (res.binary) {
    return h('div', { class: 'viewer-note' }, '텍스트가 아닌 파일입니다.', h('br'), h('br'),
      h('button', { class: 'primary', onclick: () => deck.openExternal(r.localPath) }, '외부 앱으로 열기'));
  }
  const text = res.text + (res.truncated ? '\n\n… (3MB 이후 생략)' : '');
  if (/^(md|markdown|mdx)$/.test(ext)) {
    const baseUrl = r.url.replace(/\?.*$/, '').replace(/[^/]*$/, '');
    return h('iframe', { class: 'viewer-frame', sandbox: '', srcdoc: markdownDoc(text, baseUrl) });
  }
  if (/^(csv|tsv)$/.test(ext)) {
    const rows = parseCsv(text, ext === 'tsv' ? '\t' : ',');
    const [head, ...body] = rows;
    return h('table', { class: 'viewer-table' },
      h('thead', {}, h('tr', {}, (head || []).map((c) => h('th', {}, c)))),
      h('tbody', {}, body.map((r2) => h('tr', {}, r2.map((c) => h('td', { title: c }, c))))));
  }
  let shown = text;
  if (ext === 'json') {
    try {
      shown = JSON.stringify(JSON.parse(text), null, 2);
    } catch {}
  }
  return h('pre', { class: 'viewer-pre' }, shown);
}

async function showViewer(tab, r) {
  const body = h('div', { class: 'viewer-body' }, h('div', { class: 'viewer-note' }, '불러오는 중…'));
  const reload = async () => {
    try {
      const fresh = await deck.fetch({ hostId: tab.hostId, file: r.remotePath || r.localPath });
      Object.assign(r, fresh);
      body.replaceChildren(await renderViewerBody(r));
    } catch (err) {
      body.replaceChildren(h('div', { class: 'error' }, cleanErr(err)));
    }
  };
  const head = h('div', { class: 'viewer-head' },
    h('div', { class: 'viewer-title' },
      h('div', { class: 'vname' }, r.name),
      h('div', { class: 'vpath', title: r.remotePath || r.localPath },
        `${isRemote(tab) ? hostById(tab.hostId).name + ':' : ''}${r.remotePath || r.localPath} · ${fmtSize(r.size)}`)),
    h('div', { class: 'viewer-actions' },
      h('button', { class: 'btn btn-sm', onclick: reload }, '↻ 새로고침'),
      h('button', { class: 'btn btn-sm', onclick: () => deck.openExternal(r.localPath) }, '외부 앱으로 열기'),
      h('button', { class: 'btn btn-sm', onclick: () => deck.showInFolder(r.localPath) }, '폴더 열기'),
      h('button', {
        class: 'btn btn-sm',
        onclick: async () => {
          const saved = await deck.saveAs({ localPath: r.localPath, name: r.name });
          if (saved) toast(`저장했습니다: ${saved}`);
        },
      }, '다른 이름으로 저장'),
      h('button', { class: 'btn btn-sm', onclick: () => m.close() }, '닫기 (Esc)')));
  const m = openModal({ wide: true, raw: [head, body] });
  try {
    body.replaceChildren(await renderViewerBody(r));
  } catch (err) {
    body.replaceChildren(h('div', { class: 'error' }, cleanErr(err)));
  }
}

// ───────────────────────── modals / menus / toasts ─────────────────────────
function openModal({ title, body, actions = [], wide = false, raw = null, onCancel }) {
  const root = $('#modal-root');
  const back = h('div', { class: 'modal-back' });
  const box = h('div', { class: `modal${wide ? ' wide' : ''}` });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    back.remove();
    if (!document.querySelector('.modal-back')) activeTab()?.term.focus();
  };
  const cancel = () => {
    close();
    onCancel?.();
  };
  if (raw) box.append(...raw);
  else {
    box.append(h('div', { class: 'modal-head' }, title));
    box.append(h('div', { class: 'modal-body' }, body));
    box.append(
      h('div', { class: 'modal-foot' },
        actions.map((a) => h('button', { class: a.primary ? 'primary' : a.danger ? 'danger' : 'btn', onclick: a.onClick }, a.label)))
    );
  }
  back.append(box);
  back.addEventListener('mousedown', (e) => {
    if (e.target === back) back.dataset.down = '1';
  });
  back.addEventListener('mouseup', (e) => {
    if (e.target === back && back.dataset.down) cancel();
    delete back.dataset.down;
  });
  back.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      cancel();
    } else if (e.key === 'Enter' && !e.isComposing && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') {
      const primary = actions.find((a) => a.primary);
      if (primary) {
        e.preventDefault();
        primary.onClick();
      }
    }
  });
  root.append(back);
  setTimeout(() => (box.querySelector('input, select') || box.querySelector('button.primary') || box).focus?.(), 0);
  box.tabIndex = -1;
  return { close, el: box };
}

function confirmModal({ title, message, okLabel = '확인', danger = false }) {
  return new Promise((resolve) => {
    const m = openModal({
      title,
      body: h('div', { class: 'prompt-msg' }, message),
      onCancel: () => resolve(false),
      actions: [
        { label: '취소', onClick: () => (m.close(), resolve(false)) },
        { label: okLabel, primary: !danger, danger, onClick: () => (m.close(), resolve(true)) },
      ],
    });
    if (danger) setTimeout(() => m.el.querySelector('.danger')?.focus(), 0);
  });
}

function choiceModal({ title, message, choices }) {
  return new Promise((resolve) => {
    const done = (v) => (m.close(), resolve(v));
    const m = openModal({
      title,
      body: h('div', { class: 'prompt-msg' }, message),
      onCancel: () => resolve(null),
      actions: [
        { label: '취소', onClick: () => done(null) },
        ...choices.map((c) => ({ label: c.label, primary: c.primary, danger: c.danger, onClick: () => done(c.value) })),
      ],
    });
  });
}

function promptModal(req) {
  return new Promise((resolve) => {
    const input = req.input ? h('input', { type: req.input === 'password' ? 'password' : 'text', autocomplete: 'off' }) : null;
    const done = (v) => (m.close(), resolve(v));
    const m = openModal({
      title: req.title,
      body: h('div', {}, h('div', { class: 'prompt-msg' }, req.message || ''), input ? h('div', { class: 'field' }, input) : null),
      onCancel: () => resolve(null),
      actions: [
        { label: '취소', onClick: () => done(null) },
        { label: req.okLabel || '확인', primary: !req.danger, danger: req.danger, onClick: () => done(input ? input.value : true) },
      ],
    });
  });
}
deck.onPrompt(async (req) => deck.answerPrompt(req.rid, await promptModal(req)));

function showMenu(x, y, items) {
  const root = $('#menu-root');
  root.replaceChildren();
  const menu = h('div', { class: 'ctx-menu' });
  for (const it of items) {
    if (!it) continue;
    if (it === '-') {
      menu.append(h('div', { class: 'ctx-sep' }));
      continue;
    }
    menu.append(
      h('button', {
        class: `ctx-item${it.danger ? ' danger-item' : ''}`,
        onclick: () => {
          root.replaceChildren();
          it.onClick();
        },
      }, h('span', {}, it.label), it.sc ? h('span', { class: 'sc' }, it.sc) : null)
    );
  }
  root.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  const off = (e) => {
    if (!menu.contains(e.target)) {
      root.replaceChildren();
      removeEventListener('mousedown', off, true);
    }
  };
  setTimeout(() => addEventListener('mousedown', off, true), 0);
}

function toast(msg, { error = false, sticky = false, timeout = 3500, actions = [] } = {}) {
  const el = h('div', { class: `toast${error ? ' error' : ''}` },
    h('div', { class: 'tmsg' }, msg),
    actions.map((a) => h('button', { class: a.primary ? 'primary btn-sm' : 'btn btn-sm', onclick: a.onClick }, a.label)),
    h('button', { class: 'toast-x', title: '닫기', 'aria-label': '닫기', onclick: () => close() }, '×'));
  $('#toasts').append(el);
  const close = () => el.remove();
  if (!sticky) setTimeout(close, error ? 7000 : timeout);
  return { close };
}

// ───────────────────────── new session ─────────────────────────
function programOptions(selected, { extras = true } = {}) {
  return [
    ...programs().map((p) => h('option', { value: p, selected: p === selected }, p)),
    h('option', { value: '__add' }, '＋ 다른 프로그램 추가…'),
    extras ? h('option', { value: '__shell', selected: selected === '__shell' }, '셸만 열기') : null,
    extras ? h('option', { value: '__custom', selected: selected === '__custom' }, '명령 직접 입력…') : null,
  ];
}

async function addProgramModal() {
  const v = await promptModal({
    title: '실행 프로그램 추가',
    message:
      'claude 대신 실행할 명령을 입력하세요.\n예: claude-glm, ccr code, npx @anthropic-ai/claude-code\n\n' +
      '로컬은 PowerShell 프로필의 함수와 별칭을,\n원격은 .bashrc의 별칭을 그대로 쓸 수 있습니다.',
    input: 'text',
    okLabel: '추가',
  });
  const p = (v || '').trim();
  if (!p) return null;
  if (!programs().includes(p)) {
    state.settings.programs = [...programs(), p];
    deck.setConfig({ settings: state.settings });
  }
  return p;
}

async function newSessionModal(preset = {}) {
  const cfg = await deck.getConfig();
  state.recentPaths = cfg.recentPaths || {};
  let hostId = preset.hostId || state.lastHostId || 'local';
  if (!state.hosts.find((x) => x.id === hostId)) hostId = 'local';

  const hostOptions = () => [
    ...state.hosts.map((x) =>
      h('option', { value: x.id, selected: x.id === hostId }, x.kind === 'local' ? `💻 로컬 (${x.detail})` : `🖥 ${x.name} · ${x.detail}`)),
    h('option', { value: '__add' }, '＋ 서버 추가…'),
  ];
  const hostSel = h('select', {}, hostOptions());
  const pathIn = h('input', { type: 'text', spellcheck: 'false', placeholder: '~ 또는 절대 경로' });
  const chips = h('div', { class: 'chips' });
  let lastProg = preset.program || state.lastProgram || programs()[0];
  const progSel = h('select', {}, programOptions(lastProg));
  const customIn = h('input', { type: 'text', spellcheck: 'false', placeholder: '예: npm run dev', style: 'margin-top:6px' });
  const modeSel = h('select', {});
  const argsIn = h('input', { type: 'text', spellcheck: 'false' });
  const nameIn = h('input', { type: 'text', placeholder: '비워두면 폴더 이름' });
  const favChk = h('input', { type: 'checkbox' });
  const keepChk = h('input', { type: 'checkbox', checked: state.lastKeep !== false });
  const keepRow = h('div', { class: 'field' },
    h('label', { class: 'check' }, keepChk, '세션 보존 (서버 tmux에서 실행해서, 창을 닫거나 연결이 끊겨도 계속 돌아감)'));
  const headChk = h('input', { type: 'checkbox', checked: preset.headroom ?? !!state.lastHeadroom });
  const headRow = h('div', { class: 'field' },
    h('label', { class: 'check' }, headChk, 'Headroom 적용 (컨텍스트 압축 프록시를 거쳐 실행해서 토큰 절약, headroom 설치 필요)'));
  const liveBox = h('div', { class: 'live-sessions' });
  let liveSeq = 0;
  const refreshLive = async () => {
    const seq = ++liveSeq;
    keepRow.hidden = hostId === 'local';
    liveBox.replaceChildren();
    if (hostId === 'local') return;
    let list = [];
    try {
      list = await deck.tmuxList(hostId);
    } catch {
      return;
    }
    if (seq !== liveSeq) return;
    const open = new Set(state.tabs.map((t) => t.tmux).filter(Boolean));
    list = list.filter((x) => !open.has(x.name));
    if (!list.length) return;
    const hostForLive = hostId;
    liveBox.append(
      h('label', {}, '이 서버에서 계속 실행 중인 세션 (눌러서 다시 붙기)'),
      h('div', { class: 'chips' },
        list.map((x) =>
          h('button', {
            class: 'chip live',
            title: (x.cwd || '') + (x.attached ? '\n지금 다른 곳에 연결되어 있음' : ''),
            onclick: () => {
              m.close();
              createTab({
                hostId: hostForLive,
                cwd: x.cwd || '~',
                command: x.codex ? 'codex' : programs()[0],
                tmux: x.name,
                name: x.name.replace(/^deck-/, '').replace(/-[a-z0-9]{4}$/, ''),
              });
            },
          }, '⏺ ' + x.name)))
    );
  };
  const agentFields = h('div', {},
    h('div', { class: 'field' }, h('label', {}, '대화'), modeSel),
    h('div', { class: 'field' }, h('label', {}, '추가 옵션 (선택)'), argsIn));
  const optionsByProgram = new Map();
  let previousProgram;
  const syncProgFields = () => {
    const program = progSel.value;
    if (previousProgram) optionsByProgram.set(previousProgram, argsIn.value);
    argsIn.value = optionsByProgram.get(program) || '';
    previousProgram = program;
    argsIn.placeholder = program === 'codex' ? '예: --sandbox workspace-write' : '예: --model opus';
    const index = Math.max(0, modeSel.selectedIndex);
    modeSel.replaceChildren(...modesFor(program).map((x) => h('option', { value: x.flag }, x.label)));
    modeSel.selectedIndex = index;
    customIn.hidden = progSel.value !== '__custom';
    agentFields.hidden = progSel.value === '__custom' || progSel.value === '__shell';
    headRow.hidden = !HEADROOM_TOOLS.has(progSel.value);
  };
  syncProgFields();

  const fillPaths = () => {
    const recent = state.recentPaths[hostId] || [];
    pathIn.value = preset.cwd || recent[0] || '~';
    preset.cwd = null;
    refreshLive();
    chips.replaceChildren(...recent.slice(0, 8).map((p) => h('button', { class: 'chip', title: p, onclick: () => ((pathIn.value = p), pathIn.focus()) }, shortPath(p))));
  };
  fillPaths();
  hostSel.addEventListener('change', async () => {
    if (hostSel.value === '__add') {
      const added = await hostFormModal();
      state.hosts = await deck.hosts();
      hostId = added?.id || hostId;
      hostSel.replaceChildren(...hostOptions());
      hostSel.value = hostId;
    } else hostId = hostSel.value;
    fillPaths();
  });
  progSel.addEventListener('change', async () => {
    if (progSel.value === '__add') {
      const p = await addProgramModal();
      progSel.replaceChildren(...programOptions(p || lastProg));
    }
    lastProg = progSel.value;
    syncProgFields();
    if (!customIn.hidden) customIn.focus();
  });
  const browse = async () => {
    const picked = hostId === 'local' ? await deck.pickDir({ defaultPath: pathIn.value }) : await dirBrowserModal(hostId, pathIn.value);
    if (picked) pathIn.value = picked;
  };

  const launch = () => {
    const v = progSel.value;
    if (v === '__add') return;
    let command;
    let program = null;
    if (v === '__custom') command = customIn.value.trim();
    else if (v === '__shell') command = '';
    else {
      program = v;
      command = [v, modeSel.value, argsIn.value.trim()].filter(Boolean).join(' ');
      state.lastProgram = v;
    }
    const cwd = pathIn.value.trim() || '~';
    const name = nameIn.value.trim() || undefined;
    const tmux = hostId !== 'local' && keepChk.checked ? tmuxNameFor(cwd) : null;
    if (hostId !== 'local') state.lastKeep = keepChk.checked;
    const headroom = HEADROOM_TOOLS.has(program) && headChk.checked;
    if (HEADROOM_TOOLS.has(program)) state.lastHeadroom = headChk.checked;
    state.lastHostId = hostId;
    m.close();
    const tab = createTab({ hostId, cwd, command, program, name, tmux, headroom, folder: preset.folder });
    if (favChk.checked) addFavorite({ name: tab.name, hostId, cwd, command, program, keep: !!tmux, headroom });
  };

  const m = openModal({
    title: '새 세션',
    body: h('div', {},
      h('div', { class: 'field' }, h('label', {}, '어디서'), hostSel),
      h('div', { class: 'field' }, h('label', {}, '폴더'),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, pathIn), h('button', { class: 'btn', onclick: browse }, '찾아보기…')),
        chips, liveBox),
      h('div', { class: 'field' }, h('label', {}, '실행 프로그램'), progSel, customIn),
      agentFields,
      headRow,
      keepRow,
      h('div', { class: 'field' }, h('label', {}, '탭 이름'), nameIn),
      h('label', { class: 'check' }, favChk, '빠른 실행에 저장')),
    actions: [
      { label: '취소', onClick: () => m.close() },
      { label: '시작', primary: true, onClick: launch },
    ],
  });
  setTimeout(() => {
    pathIn.focus();
    pathIn.select();
  }, 0);
}

// Switch a tab to another program (e.g. claude → claude-glm), keeping its flags and args
function changeProgramModal(t) {
  const current = t.program || programs()[0];
  const sel = h('select', {}, programOptions(current, { extras: false }));
  sel.addEventListener('change', async () => {
    if (sel.value !== '__add') return;
    const p = await addProgramModal();
    sel.replaceChildren(...programOptions(p || current, { extras: false }));
  });
  const apply = (keepConversation) => {
    const program = sel.value;
    if (program === '__add') return;
    t.command = switchCommand(t, program, keepConversation);
    t.program = program;
    persistTabs();
    renderTabs();
    m.close();
    restartTab(t);
  };
  const m = openModal({
    title: `"${t.name}" 실행 프로그램 변경`,
    body: h('div', {},
      h('div', { class: 'field' }, h('label', {}, '프로그램'), sel),
      h('div', { class: 'prompt-msg' }, `지금: ${t.command || '(셸)'}`),
      h('div', { class: 'hint' },
        '바꾸면 이 탭의 세션을 다시 시작합니다. 같은 대화 기록을 쓰는 래퍼(claude-glm 등)라면 이어서 시작할 수 있고, ' +
        'Claude와 Codex 사이에서는 추가 옵션이 초기화됩니다. 이어서 시작하면 선택한 프로그램의 최근 대화가 열립니다.')),
    actions: [
      { label: '취소', onClick: () => m.close() },
      { label: '새 대화로 시작', onClick: () => apply(false) },
      { label: '바꾸고 이어서 시작', primary: true, onClick: () => apply(true) },
    ],
  });
}

function dirBrowserModal(hostId, start) {
  return new Promise((resolve) => {
    let cur = start || '~';
    const list = h('div', { class: 'dir-list' });
    const pathEl = h('input', { class: 'dir-path', spellcheck: false });
    const done = (v) => (m.close(), resolve(v));
    const m = openModal({
      title: `${hostById(hostId).name} · 폴더 선택`,
      body: h('div', {}, pathEl, list, h('div', { class: 'hint' }, '경로를 직접 입력하고 Enter를 눌러도 됩니다.')),
      onCancel: () => resolve(null),
      actions: [
        { label: '취소', onClick: () => done(null) },
        { label: '이 폴더 선택', primary: true, onClick: () => done(cur) },
      ],
    });
    const row = (label, full, icon = '📁') =>
      h('div', { class: `frow is-dir${label.startsWith('.') && label !== '..' ? ' dot-entry' : ''}`, onclick: () => load(full), ondblclick: () => done(full) },
        h('span', { class: 'ficon' }, icon), h('span', { class: 'fname' }, label));
    async function load(p) {
      list.replaceChildren(h('div', { class: 'muted pad' }, hostId === 'local' ? '불러오는 중…' : '서버에 연결하는 중…'));
      try {
        const r = await deck.list({ hostId, dir: p });
        cur = r.path;
        pathEl.value = cur;
        const dirs = r.entries.filter((e) => e.dir).sort((a, b) => a.name.startsWith('.') - b.name.startsWith('.'));
        list.replaceChildren(
          ...(r.parent ? [row('..', r.parent, '↑')] : []),
          ...dirs.map((e) => row(e.name, joinPath(r.path, e.name, r.sep)))
        );
      } catch (err) {
        list.replaceChildren(h('div', { class: 'error' }, cleanErr(err)));
      }
    }
    pathEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        load(pathEl.value);
      }
    });
    load(cur);
  });
}

// ───────────────────────── hosts & settings ─────────────────────────
function hostFormModal() {
  return new Promise((resolve) => {
    const f = {
      name: h('input', { type: 'text', placeholder: '예: prod-api' }),
      host: h('input', { type: 'text', placeholder: '예: 10.0.0.5 또는 api.example.com' }),
      port: h('input', { type: 'number', value: '22' }),
      user: h('input', { type: 'text', placeholder: '예: ubuntu' }),
      key: h('input', { type: 'text', placeholder: '비워두면 ~/.ssh 기본 키 → 비밀번호 순으로 시도' }),
    };
    const done = (v) => (m.close(), resolve(v));
    const m = openModal({
      title: '서버 추가',
      body: h('div', {},
        h('div', { class: 'field' }, h('label', {}, '이름'), f.name),
        h('div', { class: 'row' },
          h('div', { class: 'field grow' }, h('label', {}, '호스트'), f.host),
          h('div', { class: 'field', style: 'width:96px' }, h('label', {}, '포트'), f.port)),
        h('div', { class: 'field' }, h('label', {}, '사용자'), f.user),
        h('div', { class: 'field' }, h('label', {}, '개인 키 파일'),
          h('div', { class: 'row' }, h('div', { class: 'grow' }, f.key),
            h('button', { class: 'btn', onclick: async () => { const p = await deck.pickFile({}); if (p) f.key.value = p; } }, '찾아보기…'))),
        h('div', { class: 'hint' }, '~/.ssh/config 에 있는 서버는 자동으로 목록에 뜹니다. 비밀번호는 저장하지 않고 연결할 때마다 묻습니다.')),
      onCancel: () => resolve(null),
      actions: [
        { label: '취소', onClick: () => done(null) },
        {
          label: '추가',
          primary: true,
          onClick: async () => {
            if (!f.host.value.trim()) return f.host.focus();
            const added = await deck.addHost({
              name: f.name.value.trim(),
              host: f.host.value.trim(),
              port: f.port.value,
              user: f.user.value.trim(),
              identityFile: f.key.value.trim(),
            });
            done(added);
          },
        },
      ],
    });
  });
}

async function hostsModal() {
  const body = h('div', {});
  const render = () => {
    body.replaceChildren(
      ...state.hosts.filter((x) => x.kind === 'ssh').map((x) => {
        const status = h('span', { class: 'tag' }, x.custom ? '직접 추가' : 'ssh config');
        return h('div', { class: 'host-row' },
          h('span', {}, '🖥'),
          h('div', { class: 'grow' }, h('div', { class: 'hname' }, x.name), h('div', { class: 'hdetail' }, x.detail + (x.identityFile ? `  🔑 ${basename(x.identityFile)}` : ''))),
          status,
          h('button', {
            class: 'btn btn-sm',
            onclick: async () => {
              status.className = 'tag';
              status.textContent = '연결 중…';
              try {
                const home = await deck.testHost(x.id);
                status.className = 'tag ok';
                status.textContent = `연결됨 · ${home}`;
              } catch (err) {
                status.className = 'tag bad';
                status.textContent = '실패';
                toast(`${x.name}: ${cleanErr(err)}`, { error: true });
              }
            },
          }, '연결 테스트'),
          h('button', { class: 'btn btn-sm', onclick: () => { m.close(); newSessionModal({ hostId: x.id }); } }, '세션 열기'),
          x.custom
            ? h('button', {
                class: 'danger btn-sm',
                onclick: async () => {
                  await deck.removeHost(x.id);
                  state.hosts = await deck.hosts();
                  render();
                },
              }, '삭제')
            : null);
      }),
      h('div', { class: 'hint' }, '~/.ssh/config 의 Host 항목을 자동으로 읽습니다 (HostName, User, Port, IdentityFile).')
    );
  };
  state.hosts = await deck.hosts();
  render();
  const m = openModal({
    title: '서버 관리',
    body,
    actions: [
      {
        label: '＋ 서버 추가',
        onClick: async () => {
          await hostFormModal();
          state.hosts = await deck.hosts();
          render();
        },
      },
      { label: '닫기', primary: true, onClick: () => m.close() },
    ],
  });
}

function settingsModal() {
  const s = state.settings;
  const font = h('input', { type: 'number', value: String(s.fontSize), min: '9', max: '28' });
  const shellSel = h('select', {},
    [['auto', '자동 (PowerShell 7 있으면 우선)'], ['pwsh', 'PowerShell 7 (pwsh)'], ['powershell', 'Windows PowerShell 5.1'], ['cmd', '명령 프롬프트 (cmd)']]
      .map(([v, l]) => h('option', { value: v, selected: s.localShell === v }, l)));
  const progs = h('textarea', { rows: 4, spellcheck: 'false' });
  progs.value = programs().join('\n');
  const notify = h('input', { type: 'checkbox', checked: s.notify });
  const copySel = h('input', { type: 'checkbox', checked: s.copyOnSelect });
  const appMouse = h('input', { type: 'checkbox', checked: s.appMouse });
  const diffOff = h('input', { type: 'checkbox', checked: s.hideDiffSidebar !== false });
  const autoResume = h('input', { type: 'checkbox', checked: !!s.autoResume });
  const m = openModal({
    title: '설정',
    body: h('div', {},
      h('div', { class: 'field' }, h('label', {}, '글꼴 크기'), font, h('div', { class: 'hint' }, 'Ctrl + = / Ctrl + - 로도 조절됩니다.')),
      h('div', { class: 'field' }, h('label', {}, '로컬 세션 셸'), shellSel, h('div', { class: 'hint' }, '다음에 여는 로컬 세션부터 적용됩니다.')),
      h('div', { class: 'field' }, h('label', {}, '실행 프로그램'), progs,
        h('div', { class: 'hint' }, '한 줄에 하나씩 적습니다. 새 세션 창과 탭 메뉴의 "실행 프로그램 변경"에 나옵니다. 예: claude, codex, claude-glm')),
      h('label', { class: 'check' }, copySel, '마우스로 선택하면 바로 복사 (Ctrl+C 없이)'),
      h('label', { class: 'check' }, appMouse, '터미널 앱에 마우스 넘기기 (앱 클릭·휠을 쓰는 대신, 드래그 선택은 Shift 필요)'),
      h('label', { class: 'check' }, diffOff, 'Claude가 고친 파일(diff 패널)을 터미널 오른쪽에 자동으로 띄우지 않기'),
      h('div', { class: 'hint' }, '세션을 새로 열 때마다 ~/.claude.json(원격은 해당 서버의)에 적용됩니다. 끈 뒤에도 그 세션에서 /diff로 수동 열람은 가능합니다.'),
      h('label', { class: 'check' }, autoResume, '앱을 켤 때 이전에 열려 있던 세션을 모두 자동으로 이어서 시작'),
      h('label', { class: 'check' }, notify, '창이 백그라운드일 때 응답 완료를 Windows 알림으로 받기')),
    actions: [
      { label: '취소', onClick: () => m.close() },
      {
        label: '저장',
        primary: true,
        onClick: () => {
          const list = progs.value.split('\n').map((x) => x.trim()).filter(Boolean);
          state.settings = { ...s, localShell: shellSel.value, notify: notify.checked, copyOnSelect: copySel.checked, appMouse: appMouse.checked, hideDiffSidebar: diffOff.checked, autoResume: autoResume.checked, programs: list.length ? list : ['claude', 'codex'] };
          if (!appMouse.checked) for (const t of state.tabs) t.term.write(MOUSE_OFF); // release a mouse grab already in effect
          setFontSize(parseInt(font.value, 10) || 14);
          m.close();
        },
      },
    ],
  });
}

$('#btn-new').addEventListener('click', () => newSessionModal());
$('#btn-new-empty').addEventListener('click', () => newSessionModal());
$('#btn-folder').addEventListener('click', () => newFolder());
$('#btn-hosts').addEventListener('click', hostsModal);
$('#btn-settings').addEventListener('click', settingsModal);

// ───────────────────────── self-update ─────────────────────────
async function checkUpdate() {
  const r = await deck.updateCheck().catch(() => null);
  if (!r?.behind) return;
  const t = toast(`새 버전이 있습니다 (변경 ${r.behind}개)`, {
    sticky: true,
    actions: [
      { label: '나중에', onClick: () => t.close() },
      { label: '업데이트…', primary: true, onClick: () => (t.close(), updateModal(r)) },
    ],
  });
}

function updateModal(r) {
  const running = state.tabs.filter((t) => t.status === 'running').length;
  const m = openModal({
    title: '업데이트',
    body: h('div', {},
      h('div', { class: 'update-list' },
        r.commits.map((c) => h('div', { class: 'update-row' }, h('span', { class: 'update-date' }, c.date), h('span', {}, c.subject)))),
      r.ahead ? h('div', { class: 'hint' }, `이 컴퓨터에만 있는 커밋이 ${r.ahead}개 있어 자동으로 합칠 수 없을 수 있습니다.`) : null,
      h('div', { class: 'prompt-msg' },
        '업데이트를 받은 뒤 앱을 다시 시작합니다. ' +
        (running ? `실행 중인 세션 ${running}개가 종료되며, 탭 목록은 남아 있어 "이어서 시작"으로 다시 열 수 있습니다. ` : '') +
        '필요한 패키지가 바뀐 경우 설치 창이 잠깐 뜹니다.')),
    actions: [
      { label: '나중에', onClick: () => m.close() },
      {
        label: '업데이트 후 재시작',
        primary: true,
        onClick: async () => {
          m.close();
          const t = toast('업데이트 받는 중…', { sticky: true });
          try {
            await deck.updateApply();
          } catch (err) {
            t.close();
            toast('업데이트 실패: ' + cleanErr(err), { error: true, sticky: true, actions: [] });
          }
        },
      },
    ],
  });
}

// ───────────────────────── boot ─────────────────────────
(async function init() {
  const [hosts, cfg] = await Promise.all([deck.hosts(), deck.getConfig()]);
  state.hosts = hosts;
  state.settings = { ...state.settings, ...(cfg.settings || {}) };
  if (!state.settings.programs?.length) state.settings.programs = ['claude', 'codex'];
  state.favorites = cfg.favorites || [];
  state.recentPaths = cfg.recentPaths || {};
  state.folders = cfg.folders || [];
  setSidebarWidth(state.settings.sidebarWidth || SIDEBAR_W);
  for (const t of cfg.tabs || []) createTab({ ...t, paused: true }, { activate: false });
  const first = tabById(cfg.activeTab) || state.tabs[0];
  if (first) setActive(first.id);
  renderTabs();
  renderFavorites();
  updateTopbar();
  offerResumeAll();
  setTimeout(checkUpdate, 3000);
})();

function offerResumeAll() {
  const n = pausedTabs().length;
  if (!n) return;
  for (const t of pausedTabs()) showOverlay(t); // overlays were built while tabs were still being added
  if (state.settings.autoResume) return void resumeAllTabs();
  if (n < 2) return;
  const t = toast(`이전에 열려 있던 세션 ${n}개`, {
    sticky: true,
    actions: [
      { label: '닫기', onClick: () => t.close() },
      { label: '모두 이어서 시작', primary: true, onClick: () => (t.close(), resumeAllTabs()) },
    ],
  });
}
