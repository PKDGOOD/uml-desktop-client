// A01.09/A01.11: exercise the built application, real preload/IPC and filesystem.
// Only native picker answers are replaced, in an isolated inspected test process.
// This does NOT establish native-picker usability or signed-installer support.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mac = process.platform === 'darwin';
assert.ok(mac || process.platform === 'linux', 'This harness validates macOS and Linux builds only.');
const binary = process.argv.find((arg) => arg.startsWith('--app='))?.slice(6)
  ?? (mac ? path.join(root, 'release/mac-arm64/UML Studio.app/Contents/MacOS/UML Studio')
    : path.join(root, 'release/linux-unpacked/uml-desktop-client'));
const expectF5 = process.argv.includes('--expect-f5');
await fs.access(binary);
await fs.mkdir(path.join(root, '.artifacts.local'), { recursive: true });
const output = await fs.mkdtemp(path.join(root, '.artifacts.local', 'packaged-smoke-'));
const profile = path.join(output, 'profile');
await fs.mkdir(profile);
const projectPath = path.join(output, '주문 검증.uml.json');
const svgPath = path.join(output, 'order.svg');
const source = await fs.readFile(path.join(root, 'examples/alpha-class.uml'), 'utf8');
const report = { platform: `${os.platform()} ${os.release()} ${os.arch()}`, binary,
  nativeDialogs: 'Picker answers stubbed; real renderer, preload, IPC and file writes.', checks: [], knownFailures: [] };
const archive = path.resolve(binary, mac ? '../../Resources/app.asar' : '../resources/app.asar');
report.appArchiveSha256 = createHash('sha256').update(await fs.readFile(archive)).digest('hex');
let running;
let lastPage;
const sockets = new Set();

// CDP modifier bits: Meta (Command) on macOS, Control elsewhere.
const selectAll = mac ? 4 : 2;

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function until(label, predicate, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { const value = await predicate(); if (value) return value; }
    catch (error) { last = error; }
    if (running?.exitCode !== null && running?.exitCode !== undefined) throw new Error(`App exited during ${label}`);
    await delay(100);
  }
  throw new Error(`Timed out: ${label}${last ? `: ${last.message}` : ''}`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  sockets.add(socket);
  const pending = new Map();
  const events = [];
  let contextId;
  let counter = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method) events.push(message);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timeout);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    sockets.delete(socket);
    for (const request of pending.values()) { clearTimeout(request.timeout); request.reject(new Error('CDP closed')); }
    pending.clear();
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.close(); reject(new Error('CDP connection timeout')); }, 10000);
    socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('CDP connection failed')); }, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++counter;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}) });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result?.value;
  };
  return { send, evaluate, events, setContext: (id) => { contextId = id; } };
}

async function targets(port) {
  return (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
}

async function launch() {
  const inspector = await freePort();
  let renderer = await freePort();
  while (renderer === inspector) renderer = await freePort();
  const env = { ...process.env };
  delete env.VITE_DEV_SERVER_URL;
  delete env.ELECTRON_RUN_AS_NODE;
  // Chromium refuses its sandbox as root (CI containers); only then run without it.
  const sandbox = process.getuid?.() === 0 ? ['--no-sandbox'] : [];
  running = spawn(binary, [...sandbox, `--inspect-brk=127.0.0.1:${inspector}`, '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${renderer}`, `--user-data-dir=${profile}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  running.stdout.on('data', (chunk) => { logs += chunk; });
  running.stderr.on('data', (chunk) => { logs += chunk; });
  running.on('error', (error) => { logs += error.message; });
  const target = await until('main inspector', async () => (await targets(inspector))[0]);
  const main = await connect(target.webSocketDebuggerUrl);
  await main.send('Runtime.enable');
  await main.send('Debugger.enable');
  await main.send('Runtime.runIfWaitingForDebugger');
  const paused = await until('main entry breakpoint', () => main.events.find((event) => event.method === 'Debugger.paused'));
  const frame = paused.params.callFrames[0];
  const script = main.events.find((event) => event.method === 'Debugger.scriptParsed' && event.params.scriptId === frame.location.scriptId);
  assert.ok(script, 'Main script must have an execution context');
  main.setContext(script.params.executionContextId);
  const initialized = await main.send('Debugger.evaluateOnCallFrame', { callFrameId: frame.callFrameId, expression: `
    globalThis.__smokeRequire = require;
    globalThis.__smokeElectron = require('electron');
    __smokeElectron.app.setPath('userData', ${JSON.stringify(profile)});
    __smokeElectron.dialog.showSaveDialog = async (_window, options) => ({ canceled: false,
      filePath: options.title === 'Export diagram' ? ${JSON.stringify(svgPath)} : ${JSON.stringify(projectPath)} });
    __smokeElectron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(projectPath)}] });
    __smokeElectron.dialog.showMessageBoxSync = () => 1;
    globalThis.__smokeOpened = [];
    __smokeElectron.shell.openExternal = async (url) => { __smokeOpened.push(url); };`, returnByValue: true });
  if (initialized.exceptionDetails) throw new Error(JSON.stringify(initialized.exceptionDetails));
  await main.send('Debugger.resume');
  const pageTarget = await until('packaged renderer', async () => (await targets(renderer))
    .find((item) => item.type === 'page' && item.url.startsWith('file:')));
  const page = await connect(pageTarget.webSocketDebuggerUrl);
  lastPage = page;
  // Replays earlier console and log entries, so CSP reports from startup are seen too.
  await page.send('Log.enable');
  await page.send('Runtime.enable');
  await until('workspace', () => page.evaluate(`!!document.querySelector('.app-menubar')`));
  assert.equal(await main.evaluate('__smokeElectron.app.getPath("userData")'), profile);
  await page.evaluate('window.confirm = () => true');
  return { main, page, renderer, logs: () => logs };
}

// CSP violations and Monaco's "falling back to the main thread" warning, as text.
function policyProblems(page) {
  return page.events.flatMap((event) => {
    const text = event.method === 'Log.entryAdded' ? event.params.entry.text
      : event.method === 'Runtime.consoleAPICalled' ? event.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ')
        : '';
    return /Content Security Policy|web worker|Falling back/i.test(text) ? [text.slice(0, 300)] : [];
  });
}

async function stop() {
  for (const socket of [...sockets]) socket.close();
  if (running && running.exitCode === null) {
    const exited = once(running, 'exit');
    running.kill('SIGTERM');
    const timeout = setTimeout(() => running?.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(timeout);
  }
  running = undefined;
}

/** Forced termination: no close question, no shutdown code. */
async function kill() {
  for (const socket of [...sockets]) socket.close();
  const exited = once(running, 'exit');
  running.kill('SIGKILL');
  await exited;
  running = undefined;
}

async function click(page, text, selector = 'button') {
  await until(`button ${text}`, () => page.evaluate(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find((item) => item.textContent.trim() === ${JSON.stringify(text)} && !item.disabled);
    if (!button) return false; button.click(); return true;
  })()`));
}

async function fillCreate(page, button, name) {
  await click(page, button, '.app-menubar button');
  await until('create dialog', () => page.evaluate('!!document.querySelector("dialog[open] #create-name")'));
  await page.evaluate(`(() => {
    const input = document.querySelector('#create-name');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(name)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click(page, 'Create', 'dialog button');
}

/** Creates a project or diagram; an unsaved-changes question (A07.04) is answered Don't Save. */
async function create(page, button, name) {
  await fillCreate(page, button, name);
  await until('dialog closed', () => page.evaluate(`(() => {
    const unsaved = document.querySelector('dialog[open][aria-labelledby="unsaved-title"]');
    if (unsaved) { [...unsaved.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Don\u2019t Save').click(); return false; }
    return !document.querySelector('dialog[open]');
  })()`));
}

async function replaceEditor(page, text) {
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await until('Monaco text input focus', () => page.evaluate(`(() => {
    const input = document.querySelector('.monaco-editor [role="textbox"]');
    if (!input) return false;
    input.focus();
    return document.activeElement === input;
  })()`));
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: selectAll, windowsVirtualKeyCode: 65 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: selectAll, windowsVirtualKeyCode: 65 });
  // Monaco's native EditContext treats CDP insertText as typed lines and applies
  // auto-indent. Dispatch a paste with its own data, without changing OS clipboard.
  await page.evaluate(`(() => {
    const data = new DataTransfer(); data.setData('text/plain', ${JSON.stringify(text)});
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  })()`);
  await until('parsed diagram', () => page.evaluate(`document.querySelector('.status-bar')?.textContent.includes('5 elements') && !document.querySelector('.dsl-error')`));
}

async function screenshot(page, name) {
  const image = await page.send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(output, name), Buffer.from(image.data, 'base64'));
}

try {
  let app = await launch();
  await create(app.page, 'New', 'Packaged 주문 QA');
  await create(app.page, '+ Diagram', 'Order QA');
  await replaceEditor(app.page, source);
  await click(app.page, 'Save', '.app-menubar button');
  await until('confirmed save', () => app.page.evaluate(`document.querySelector('.file-notice')?.textContent.includes('Project saved.')`));
  const saved = JSON.parse(await fs.readFile(projectPath, 'utf8'));
  assert.equal(saved.project.name, 'Packaged 주문 QA');
  const [diagramId] = Object.keys(saved.diagrams);
  assert.equal(saved.diagrams[diagramId].model.elements.length, 5);
  assert.equal(saved.diagrams[diagramId].text.trim(), source.trim());
  assert.equal(await app.page.evaluate('!!document.querySelector(".dirty-dot")'), false);
  // A07.07: the file status names the confirmed save.
  assert.equal(await app.page.evaluate(`document.querySelector('[data-file-status]')?.textContent`), 'Saved');
  report.checks.push('New project → new diagram → real Monaco text input → IPC save → exact draft on disk');
  await fs.writeFile(path.join(output, 'first-launch.log'), app.logs());
  await stop();

  app = await launch();
  await click(app.page, 'Open', '.app-menubar button');
  await until('reopened', () => app.page.evaluate(`document.querySelector('.file-notice')?.textContent.includes('Project opened.')`));
  await until('reopened content', () => app.page.evaluate(`document.querySelector('.status-bar')?.textContent.includes('5 elements')`));
  await click(app.page, 'Save', '.app-menubar button');
  await until('resaved', () => app.page.evaluate(`document.querySelector('.file-notice')?.textContent.includes('Project saved.')`));
  const reopened = JSON.parse(await fs.readFile(projectPath, 'utf8'));
  assert.deepEqual(reopened.diagrams, saved.diagrams);
  await click(app.page, 'Export SVG', '.app-menubar button');
  await until('SVG exists', async () => (await fs.readFile(svgPath, 'utf8')).includes('<svg'));
  assert.match(await fs.readFile(svgPath, 'utf8'), /OrderItem/);
  await until('export settled', () => app.page.evaluate(`![...document.querySelectorAll('.app-menubar button')]
    .find((button) => button.textContent.trim() === 'Export SVG')?.disabled`));
  await click(app.page, 'Fit All');
  await app.page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await screenshot(app.page, 'reopened.png');
  report.checks.push('New application process → real IPC open → resave semantic/draft equality → SVG file');

  // Before the deliberate escapes below, which the CSP reports too.
  const normalFlowProblems = policyProblems(app.page);

  // A09.03: the app page cannot leave the app or open windows; an approved link goes to the browser.
  const repoLink = 'https://github.com/PKDGOOD/uml-desktop-client/issues';
  const pageCount = async () => (await targets(app.renderer)).filter((item) => item.type === 'page').length;
  const pagesBefore = await pageCount();
  const appHref = await app.page.evaluate('location.href');
  const gesture = (expression) => app.page.send('Runtime.evaluate', { expression, userGesture: true, returnByValue: true });
  await gesture(`window.__smokeWindows = [window.open('https://example.com/'), window.open(${JSON.stringify(repoLink)}),
    window.open(location.href)].map((handle) => handle === null)`);
  assert.deepEqual(await app.page.evaluate('window.__smokeWindows'), [true, true, true], 'window.open must return no window');
  await gesture(`(() => { const link = document.createElement('a'); link.href = ${JSON.stringify(repoLink)};
    document.body.append(link); link.click(); link.remove(); })()`);
  await gesture(`location.href = 'https://example.com/'`);
  await gesture(`location.assign('file:///etc/hosts')`);
  await gesture(`(() => { const frame = document.createElement('iframe'); frame.id = 'smoke-frame';
    frame.src = 'https://example.com/'; document.body.append(frame); })()`);
  await delay(1500);
  const after = await app.page.evaluate(`({ url: location.href, api: typeof window.electronAPI,
    frame: (() => { try { return document.querySelector('#smoke-frame').contentWindow.location.href; } catch { return 'cross-origin'; } })() })`);
  assert.equal(after.url, appHref, 'the app page must not navigate away');
  assert.equal(after.api, 'object');
  // Blocked by the navigation guard (about:blank) or, with the CSP, by frame-src (Chromium's error page).
  assert.ok(['about:blank', 'chrome-error://chromewebdata/'].includes(after.frame), `a subframe must not load a remote page: ${after.frame}`);
  await app.page.evaluate(`document.querySelector('#smoke-frame').remove()`);
  assert.equal(await pageCount(), pagesBefore, 'no new window may appear');
  assert.deepEqual(await app.main.evaluate('__smokeOpened'), [repoLink, repoLink],
    'only the approved link, from window.open and from a link click, goes to the browser');
  report.checks.push('Blocked navigation, subframe navigation and new windows; approved link routed to the browser');

  // A09.02: everything above ran under the CSP without a violation and with Monaco's worker;
  // code execution and network requests the policy forbids fail.
  assert.deepEqual(normalFlowProblems, [], 'the normal flow must not hit the CSP or lose the editor worker');
  const csp = await app.page.evaluate(`(async () => {
    const violations = [];
    document.addEventListener('securitypolicyviolation', (event) => violations.push(event.effectiveDirective));
    const throws = (run) => { try { run(); return false; } catch { return true; } };
    const rejects = async (run) => { try { await run(); return false; } catch { return true; } };
    const result = {
      meta: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null,
      // DevTools lets code it evaluates use eval; run the attempts later, as page code.
      ...(await new Promise((resolve) => setTimeout(() => resolve({
        eval: throws(() => (0, eval)('1')),
        fn: throws(() => new Function('return 1')()),
      }), 0))),
      timerString: await new Promise((resolve) => { window.__smokeTimer = false; setTimeout('window.__smokeTimer = true', 0);
        setTimeout(() => resolve(!window.__smokeTimer), 100); }),
      fetchWeb: await rejects(() => fetch('https://example.com/')),
      fetchFile: await rejects(() => fetch('file:///etc/hosts')),
      blobWorker: await new Promise((resolve) => {
        try { const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' })));
          worker.onmessage = () => resolve(false); worker.onerror = () => resolve(true); setTimeout(() => resolve(true), 1000);
        } catch { resolve(true); } }),
    };
    window.__smokeInline = false;
    const script = document.createElement('script'); script.textContent = 'window.__smokeInline = true'; document.head.append(script);
    const dataScript = document.createElement('script'); dataScript.src = 'data:text/javascript,window.__smokeInline=true'; document.head.append(dataScript);
    const image = await new Promise((resolve) => { const img = new Image(); img.onload = () => resolve(false);
      img.onerror = () => resolve(true); img.src = 'https://example.com/pixel.png'; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    script.remove(); dataScript.remove();
    return { ...result, inline: !window.__smokeInline, image, violations: [...new Set(violations)].sort() };
  })()`);
  report.csp = csp;
  assert.match(csp.meta ?? '', /default-src 'none'/);
  assert.doesNotMatch(csp.meta, /unsafe-eval/);
  for (const key of ['eval', 'fn', 'timerString', 'fetchWeb', 'fetchFile', 'blobWorker', 'inline', 'image']) {
    assert.equal(csp[key], true, `CSP must block ${key}`);
  }
  for (const directive of ['connect-src', 'img-src', 'script-src-elem']) {
    assert.ok(csp.violations.includes(directive), `expected a ${directive} violation, saw ${csp.violations}`);
  }
  report.checks.push('CSP: editor and worker run without violations; eval, inline/data scripts, blob workers, fetch and remote images blocked');

  await app.main.evaluate(`globalThis.__smokeBrowser = new __smokeElectron.BrowserWindow({ width: 1400, height: 900, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, partition: 'smoke-browser' } });
    __smokeBrowser.loadFile(__smokeRequire('node:path').join(__smokeElectron.app.getAppPath(), 'dist/index.html'),
      { query: { 'smoke-browser': '1' } });`);
  const browserTarget = await until('browser-mode renderer', async () => (await targets(app.renderer))
    .find((item) => item.type === 'page' && item.url.includes('smoke-browser=1')));
  const browser = await connect(browserTarget.webSocketDebuggerUrl);
  lastPage = browser;
  await until('browser workspace', () => browser.evaluate(`!!document.querySelector('.app-menubar')`));
  assert.equal(await browser.evaluate('typeof window.electronAPI'), 'undefined');
  await browser.evaluate(`window.confirm = () => true; window.__blockedDownloads = 0;
    HTMLAnchorElement.prototype.click = function () { window.__blockedDownloads++; };`);
  await create(browser, 'New', 'Browser blocked download');
  await create(browser, '+ Diagram', 'Unsaved browser diagram');
  assert.equal(await browser.evaluate('!!document.querySelector(".dirty-dot")'), true);
  await click(browser, 'Save', '.app-menubar button');
  await until('download requested', () => browser.evaluate('window.__blockedDownloads === 1'));
  const browserState = await browser.evaluate(`({ dirty: !!document.querySelector('.dirty-dot'),
    notice: document.querySelector('.file-notice')?.textContent, requests: window.__blockedDownloads })`);
  report.browserSave = browserState;
  await screenshot(browser, 'browser-save.png');
  if (expectF5) {
    assert.equal(browserState.dirty, false, 'F5 no longer reproduces: remove --expect-f5 and verify the fixed contract.');
    report.knownFailures.push('F5: blocked browser download incorrectly cleared dirty state');
  } else {
    assert.equal(browserState.dirty, true, 'F5: a blocked download must retain unsaved state.');
    assert.match(browserState.notice, /Download requested.*Verify the file.*unsaved/);
    assert.equal(await browser.evaluate(`document.querySelector('[data-file-status]')?.textContent`), 'Download requested \u2014 verify the file');
    report.checks.push('Blocked browser download preserves dirty state');
    // A07.04: in the browser, Save in the unsaved-changes question only requests a download, so New does not continue.
    await fillCreate(browser, 'New', 'Browser replaced too early');
    await until('unsaved question', () => browser.evaluate('!!document.querySelector(\'dialog[open][aria-labelledby="unsaved-title"]\')'));
    await click(browser, 'Save', 'dialog[aria-labelledby="unsaved-title"] button');
    await until('guard download requested', () => browser.evaluate('window.__blockedDownloads === 2'));
    await click(browser, 'Cancel', 'dialog[open] button');
    await until('create dialog closed', () => browser.evaluate('!document.querySelector("dialog[open]")'));
    const kept = await browser.evaluate(`({ dirty: !!document.querySelector('.dirty-dot'),
      name: document.querySelector('.project-chip span')?.textContent })`);
    assert.deepEqual(kept, { dirty: true, name: 'Browser blocked download' });
    report.checks.push('Browser download request from the unsaved-changes question does not replace the project');
    await create(browser, 'New', 'Browser clean project');
    assert.equal(await browser.evaluate('!!document.querySelector(".dirty-dot")'), false);
    await click(browser, 'Save', '.app-menubar button');
    await until('clean download requested', () => browser.evaluate('window.__blockedDownloads === 3'));
    const clean = await browser.evaluate(`({ dirty: !!document.querySelector('.dirty-dot'),
      notice: document.querySelector('.file-notice')?.textContent })`);
    assert.equal(clean.dirty, false);
    assert.match(clean.notice, /Download requested.*Verify the file before closing/);
    assert.doesNotMatch(clean.notice, /changes remain unsaved/);
    report.checks.push('Clean browser project does not claim nonexistent unsaved edits');
  }
  await fs.writeFile(path.join(output, 'second-launch.log'), app.logs());
  await stop();

  // A08.05: forced termination with unsaved edits, then Keep for later and Recover as unsaved copy.
  const savedBytes = await fs.readFile(projectPath);
  app = await launch();
  await click(app.page, 'Open', '.app-menubar button');
  await until('reopened for recovery', () => app.page.evaluate(`document.querySelector('.status-bar')?.textContent.includes('5 elements')`));
  await replaceEditor(app.page, `${source.trim()}\n// unsaved edit before a crash\n`);
  await until('acknowledged checkpoint', () => app.page.evaluate(`/Recovery point \\d/.test(document.querySelector('.status-bar')?.textContent ?? '')`));
  const markers = path.join(profile, 'history', '_sessions');
  await until('session marker with the checkpoint', async () => {
    for (const name of await fs.readdir(markers).catch(() => [])) {
      const marker = JSON.parse(await fs.readFile(path.join(markers, name), 'utf8').catch(() => '{}'));
      if (marker.project?.unsaved && marker.project.checkpoint && marker.project.destination === path.basename(projectPath)) return true;
    }
    return false;
  });
  await kill();

  const recoveryDialog = 'dialog[open][aria-labelledby="recovery-title"]';
  app = await launch();
  await until('recovery offered', () => app.page.evaluate(`!!document.querySelector('${recoveryDialog}')`));
  const offered = await app.page.evaluate(`document.querySelector('${recoveryDialog}').textContent`);
  assert.match(offered, /Packaged 주문 QA/);
  assert.ok(offered.includes(path.basename(projectPath)), 'the prompt names the project file');
  await screenshot(app.page, 'recovery-offered.png');
  await click(app.page, 'Keep for later', `${recoveryDialog} button`);
  await until('prompt closed', () => app.page.evaluate(`!document.querySelector('${recoveryDialog}')`));
  await kill();

  app = await launch();
  await until('recovery offered again', () => app.page.evaluate(`!!document.querySelector('${recoveryDialog}')`));
  await click(app.page, 'Recover as unsaved copy', `${recoveryDialog} button`);
  await until('recovered', () => app.page.evaluate(`document.querySelector('.file-notice')?.textContent.includes('as an unsaved copy')`));
  const recovered = await app.page.evaluate(`({ dirty: !!document.querySelector('.dirty-dot'),
    name: document.querySelector('.project-chip span')?.textContent })`);
  assert.deepEqual(recovered, { dirty: true, name: 'Packaged 주문 QA' });
  assert.ok((await fs.readFile(projectPath)).equals(savedBytes), 'recovery must not change the saved project file');
  // The copy has no destination: Save asks where to save (the stubbed picker answers the same path).
  await click(app.page, 'Save', '.app-menubar button');
  await until('recovered copy saved', () => app.page.evaluate(`document.querySelector('.file-notice')?.textContent.includes('Project saved.')`));
  const recoveredFile = JSON.parse(await fs.readFile(projectPath, 'utf8'));
  assert.match(Object.values(recoveredFile.diagrams)[0].text, /unsaved edit before a crash/);
  report.checks.push('Forced termination (SIGKILL) → recovery offered with project file and time → Keep for later → offered again → Recover as unsaved copy; saved file unchanged');
  await fs.writeFile(path.join(output, 'recovery-launch.log'), app.logs());
  report.status = report.knownFailures.length ? 'baseline-with-known-failure' : 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = error.stack;
  if (lastPage) {
    try {
      report.failedView = await lastPage.evaluate(`({ text: document.body.innerText,
        focus: document.activeElement?.outerHTML?.slice(0, 400) })`);
      await screenshot(lastPage, 'failure.png');
    } catch { /* The process may already have exited; keep the original failure. */ }
  }
  process.exitCode = 1;
} finally {
  await stop();
  await fs.writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ status: report.status, checks: report.checks, knownFailures: report.knownFailures, output, error: report.error, failedView: report.failedView }, null, 2));
}
