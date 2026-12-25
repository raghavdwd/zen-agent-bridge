import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { readFrames, writeFrame } from '../bridge/protocol.mjs';

const background = (await Promise.all(['background.js', 'network.js'].map(file =>
  readFile(new URL(`../extension/${file}`, import.meta.url), 'utf8')))).join('\n');
const panel = 'moz-extension://test/sidebar.html';

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(...args) { return listeners.map(listener => listener(...args)); },
  };
}

function makePort() {
  const onDisconnect = event();
  let connected = true;
  return {
    onDisconnect,
    onMessage: event(),
    disconnect() {
      if (!connected) return;
      connected = false;
      onDisconnect.emit();
    },
  };
}

async function share(t) {
  const host = makePort();
  const responses = [];
  const pending = new Map();
  const pagePorts = new Map();
  const pageEvents = [];
  host.postMessage = message => {
    responses.push(message);
    pending.get(message.id)?.(message);
  };
  const tabs = new Map([
    [1, { id: 1, windowId: 10, url: 'https://app.test/', status: 'complete' }],
    [2, { id: 2, windowId: 10, url: 'https://unrelated.test/', status: 'complete' }],
  ]);
  const browser = {
    action: { onClicked: event(), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    permissions: { contains: async () => true },
    runtime: { getURL: () => panel, connectNative: () => host, onMessage: event(), onConnect: event() },
    sidebarAction: { toggle: async () => {} },
    scripting: { executeScript: async () => {} },
    windows: {
      opened: [],
      removed: [],
      update: async () => {},
      create: async options => {
        browser.windows.opened.push(options);
        return { id: 100 + browser.windows.opened.length };
      },
      remove: async id => { browser.windows.removed.push(id); },
    },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      get: async id => tabs.get(id),
      create: async ({ url, active, windowId }) => {
        const tab = { id: 3, url, active, windowId, status: 'complete' };
        tabs.set(tab.id, tab);
        return tab;
      },
      update: async (id, changes) => Object.assign(tabs.get(id), changes),
      reload: async id => {
        tabs.get(id).status = 'loading';
        browser.tabs.onUpdated.emit(id, { status: 'loading' });
      },
      remove: async id => {
        tabs.delete(id);
        browser.tabs.onRemoved.emit(id);
      },
      connect(id) {
        const port = makePort();
        const documentId = tabs.get(id).documentId ?? id;
        pagePorts.set(id, port);
        port.handlers = {};
        port.postMessage = message => {
          pageEvents.push({ tabId: id, op: message.op, type: message.args?.type, activity: message.args?.op, args: message.args });
          const custom = port.handlers[message.op];
          if (custom) return custom(message);
          const { type, deltaY } = message.args ?? {};
          const results = {
            begin: { documentId },
            snapshot: message.args?.include === 'text' ? { tabId: id, text: 'Visible page' } : { tabId: id },
            prepare: { label: 'Save' },
            execute: {
              pointer_click: { status: 'clicked', method: 'pointer', trusted: false },
              scroll: { status: 'scrolled', deltaY, movedBy: deltaY, scrollY: deltaY, atBottom: false },
              select_text: { status: 'selected' },
            }[type] ?? { status: 'clicked' },
          };
          port.onMessage.emit({ id: message.id, result: results[message.op] ?? true });
        };
        return port;
      },
    },
    webRequest: {
      onBeforeRequest: event(),
      onBeforeRedirect: event(),
      onCompleted: event(),
      onErrorOccurred: event(),
    },
  };
  runInNewContext(background, { browser, crypto, URL, setTimeout, clearTimeout });
  const panelMessage = (op, args = {}) => browser.runtime.onMessage.emit({ op, ...args }, { url: panel })[0];
  t.after(() => panelMessage('stop'));
  await panelMessage('share', { tabId: 1 });
  host.onMessage.emit({ kind: 'ready' });
  let requestCount = 0;
  async function request(op, args = {}, clientId = 'approved-client') {
    const id = String(++requestCount);
    host.onMessage.emit({ kind: 'request', id, clientId, op, args });
    await new Promise(resolve => setImmediate(resolve));
    if ((await panelMessage('status')).approval?.id === id) return;
    if (response(id)) return response(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`No response to ${op}`));
      }, 3_000);
      pending.set(id, message => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(message);
      });
    });
  }
  function response(id) {
    return responses.find(message => message.id === id);
  }
  async function decide(decision) {
    const { approval } = await panelMessage('status');
    assert.ok(approval);
    await panelMessage('decide', { id: approval.id, clientId: approval.clientId, decision });
    return response(approval.id);
  }
  return { browser, host, request, decide, panelMessage, tabs, pagePorts, pageEvents };
}

test('all-tool approval is scoped to one session and its tabs', async t => {
  const { request, decide, panelMessage, tabs, browser } = await share(t);
  assert.match((await request('snapshot')).error, /Approve/);
  assert.equal(await request('connect'), undefined);
  assert.equal((await decide('session')).result.permission, 'session');
  assert.match((await request('snapshot', {}, 'another-client')).error, /Approve/);
  assert.match((await request('snapshot', { tabId: 2 })).error, /tab ID/);
  assert.match((await request('tab_create', { url: 'file:///tmp/private' })).error, /HTTP/);

  const created = await request('tab_create', { url: 'https://app.test/work' });
  const { tabId } = created.result;
  assert.equal(tabs.get(tabId).active, false);
  assert.deepEqual(Array.from((await request('tab_list')).result, tab => tab.tabId), [1, tabId]);
  assert.equal((await request('snapshot', { tabId })).result.tabId, tabId);
  assert.equal((await request('click', { tabId, target: 'control' })).result.status, 'clicked');
  assert.equal((await request('pointer_click', { tabId, target: 'control' })).result.method, 'pointer');
  assert.equal((await request('tab_focus', { tabId })).result.status, 'focused');
  assert.equal(tabs.get(tabId).active, true);
  assert.equal((await request('tab_reload', { tabId })).result.status, 'reloading');
  const snapshot = request('snapshot', { tabId });
  await new Promise(resolve => setImmediate(resolve));
  tabs.get(tabId).status = 'complete';
  browser.tabs.onUpdated.emit(tabId, { status: 'complete' }, tabs.get(tabId));
  assert.equal((await snapshot).result.tabId, tabId);
  assert.equal((await panelMessage('status')).approval, undefined);
  assert.match((await request('tab_close', { tabId: 1 })).error, /agent-created/);
  tabs.get(tabId).url = 'https://other.test/';
  assert.match((await request('snapshot', { tabId })).error, /outside/);
  tabs.get(1).url = 'https://other.test/';
  browser.tabs.onUpdated.emit(1, { url: tabs.get(1).url });
  assert.equal((await panelMessage('status')).state, 'off');
  assert.ok(tabs.has(tabId));
});

test('same-origin navigation restores the cursor and preserves approval and capture', async t => {
  const { request, decide, browser, panelMessage, tabs, pagePorts, pageEvents } = await share(t);
  await request('connect');
  await decide('session');
  assert.equal(pageEvents.at(-1).activity, 'connect');
  assert.equal((await request('network_start')).result.capturing, true);
  assert.equal(pageEvents.at(-1).activity, 'network_start');
  const navigation = {
    tabId: 1, frameId: 0, type: 'main_frame', requestId: 'navigation',
    url: 'https://app.test/getting-started', method: 'GET', timeStamp: 100,
  };
  browser.webRequest.onBeforeRequest.emit(navigation);
  const oldPage = pagePorts.get(1);
  oldPage.disconnect();
  browser.tabs.onUpdated.emit(1, { status: 'loading' });
  tabs.get(1).url = navigation.url;
  browser.tabs.onUpdated.emit(1, { url: navigation.url });
  browser.tabs.onUpdated.emit(1, { status: 'complete' }, tabs.get(1));
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(pagePorts.get(1), oldPage);
  assert.equal(pageEvents.at(-1).activity, 'network_start');
  browser.webRequest.onCompleted.emit({ ...navigation, statusCode: 200, timeStamp: 127 });
  assert.equal((await panelMessage('status')).permission, 'session');
  assert.equal((await request('snapshot')).result.tabId, 1);
  assert.notEqual(pagePorts.get(1), oldPage);
  const capture = (await request('network_read')).result;
  assert.equal(capture.capturing, true);
  assert.equal(capture.requests[0].status, 200);
  assert.equal((await request('tab_reload', { tabId: 1 })).result.status, 'reloading');
  assert.equal((await panelMessage('status')).state, 'connected');
});

test('scroll is bounded and only moves the page after approval', async t => {
  const { request, decide, panelMessage, pageEvents } = await share(t);
  await request('connect');
  await decide('approve');
  assert.match((await request('scroll', { deltaY: 2_001 })).error, /2,000/);
  await request('scroll', { deltaY: 480 });
  assert.equal((await panelMessage('status')).approval.label, 'Scroll down 480 pixels');
  assert.equal(pageEvents.at(-1).activity, 'scroll');
  assert.equal(pageEvents.some(event => event.type === 'scroll'), false);
  assert.deepEqual((await decide('approve')).result, {
    status: 'scrolled', deltaY: 480, movedBy: 480, scrollY: 480, atBottom: false,
  });
  assert.deepEqual(pageEvents.filter(event => event.type === 'scroll').map(event => event.op), ['preview', 'execute']);
});

test('scroll after reload waits for the new document and can run before the tab finishes loading', async t => {
  const { request, decide, tabs, pagePorts, pageEvents } = await share(t);
  await request('connect');
  await decide('session');
  assert.equal((await request('tab_reload', { tabId: 1 })).result.status, 'reloading');
  const scroll = request('scroll', { deltaY: 350 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pageEvents.some(event => event.op === 'execute' && event.type === 'scroll'), false);
  tabs.get(1).documentId = 10;
  pagePorts.get(1)?.disconnect();
  const result = (await scroll).result;
  assert.equal(tabs.get(1).status, 'loading');
  assert.equal(result.movedBy, 350);
});

test('selecting existing text follows the normal approval flow', async t => {
  const { request, decide, panelMessage, pageEvents } = await share(t);
  await request('connect');
  await decide('approve');
  await request('select_text', { target: 'editor', text: 'Headline' });
  assert.equal((await panelMessage('status')).approval.text, 'Headline');
  assert.equal(pageEvents.some(event => event.op === 'execute' && event.type === 'select_text'), false);
  assert.equal((await decide('approve')).result.status, 'selected');
  assert.equal(pageEvents.findLast(event => event.op === 'execute').args.text, 'Headline');
});

test('tab listing can finish while a compact snapshot is in flight', async t => {
  const { request, decide, pagePorts } = await share(t);
  await request('connect');
  await decide('session');
  const port = pagePorts.get(1);
  let sendSnapshot;
  port.handlers.snapshot = message => {
    assert.equal(message.args.include, 'text');
    assert.equal(message.args.maxChars, 80);
    sendSnapshot = () => port.onMessage.emit({ id: message.id, result: { text: 'Visible page' } });
  };
  const snapshot = request('snapshot', { include: 'text', maxChars: 80 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof sendSnapshot, 'function');
  assert.equal((await request('tab_list')).result.length, 1);
  sendSnapshot();
  assert.equal((await snapshot).result.text, 'Visible page');
  assert.equal((await snapshot).result.controls, undefined);
});

test('competing actions queue in order and a canceled queued action never runs', async t => {
  const { host, request, decide, pagePorts, pageEvents } = await share(t);
  await request('connect');
  await decide('session');
  const page = pagePorts.get(1);
  let release;
  page.handlers.execute = message => {
    if (message.args.target === 'first') {
      release = () => page.onMessage.emit({ id: message.id, result: { status: 'clicked' } });
    } else {
      page.onMessage.emit({ id: message.id, result: { status: 'clicked' } });
    }
  };
  const first = request('click', { target: 'first' });
  const second = request('click', { target: 'second' });
  host.onMessage.emit({
    kind: 'request', clientId: 'approved-client', id: 'canceled', op: 'click', args: { target: 'skip' },
  });
  host.onMessage.emit({ kind: 'cancel', clientId: 'approved-client', id: 'canceled' });
  assert.equal((await request('tab_list')).result.length, 1);
  for (let attempt = 0; !release && attempt < 30; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(typeof release, 'function');
  assert.deepEqual(pageEvents.filter(event => event.op === 'execute').map(event => event.args.target), ['first']);
  release();
  assert.equal((await first).result.status, 'clicked');
  assert.equal((await second).result.status, 'clicked');
  assert.deepEqual(pageEvents.filter(event => event.op === 'execute').map(event => event.args.target), ['first', 'second']);
});

test('clicks distinguish dispatch from an observed result', async t => {
  const { request, decide, pagePorts } = await share(t);
  await request('connect');
  await decide('session');
  const page = pagePorts.get(1);
  let checks = 0;
  page.handlers.click_state = message => {
    checks += 1;
    page.onMessage.emit({ id: message.id, result: checks > 1 });
  };
  const click = (await request('click', { target: 'like', expect: { pressed: true } })).result;
  assert.equal(click.acknowledgement, 'event_dispatched');
  assert.equal(click.verification, 'matched');
  assert.equal(click.effectVerified, true);
  const unverified = (await request('click', { target: 'hide' })).result;
  assert.equal(unverified.verification, 'not_requested');
  assert.equal(unverified.effectVerified, false);
  page.handlers.ready = message => page.onMessage.emit({ id: message.id, result: false });
  const timeout = (await request('click', {
    target: 'comment', expect: { textContains: 'New comment', timeoutMs: 250 },
  })).result;
  assert.equal(timeout.status, 'clicked');
  assert.equal(timeout.verification, 'timeout');
  assert.equal(timeout.effectVerified, false);
});

test('a snapshot retries a transient empty viewport after an action', async t => {
  const { request, decide, pagePorts } = await share(t);
  await request('connect');
  await decide('session');
  await request('scroll', { deltaY: 320 });
  const page = pagePorts.get(1);
  let attempts = 0;
  page.handlers.snapshot = message => {
    attempts += 1;
    page.onMessage.emit({ id: message.id, result: { text: attempts === 1 ? '' : 'The new post' } });
  };
  assert.equal((await request('snapshot', { include: 'text' })).result.text, 'The new post');
  assert.equal(attempts, 2);
});

test('a click losing its reply to navigation reports the observation without confirming the click', async t => {
  const { request, decide, tabs, browser, pagePorts } = await share(t);
  await request('connect');
  await decide('session');
  const oldPage = pagePorts.get(1);
  let disconnected = false;
  oldPage.onDisconnect.addListener(() => { disconnected = true; });
  oldPage.handlers.execute = () => {
    const tab = tabs.get(1);
    tab.status = 'loading';
    browser.tabs.onUpdated.emit(1, { status: 'loading' }, tab);
    assert.equal(disconnected, false);
    oldPage.disconnect();
    tab.url = 'https://app.test/next';
    tab.status = 'complete';
    browser.tabs.onUpdated.emit(1, { url: tab.url, status: 'complete' }, tab);
  };
  const reply = await request('click', { target: 'control' });
  assert.equal(reply.error, undefined);
  assert.equal(reply.result.status, 'navigated');
  assert.equal(reply.result.clickConfirmed, false);
  assert.equal((await request('wait', { urlContains: '/next' })).result.url, 'https://app.test/next');
});

test('wait checks expected text and network capture waits for the new tab URL', async t => {
  const { request, decide, tabs, browser, pagePorts } = await share(t);
  await request('connect');
  await decide('session');
  const original = pagePorts.get(1);
  let ready = false;
  original.handlers.ready = message => {
    assert.equal(message.args.textContains, 'Expected page');
    original.onMessage.emit({ id: message.id, result: ready });
  };
  const wait = request('wait', { textContains: 'Expected page', timeoutMs: 1_000 });
  await new Promise(resolve => setImmediate(resolve));
  ready = true;
  assert.equal((await wait).result.status, 'ready');
  ready = false;
  assert.match((await request('wait', { textContains: 'Expected page', timeoutMs: 250 })).error, /Timed out/);

  const create = browser.tabs.create;
  browser.tabs.create = async options => {
    const tab = await create(options);
    tab.url = undefined;
    tab.status = 'loading';
    return tab;
  };
  const { tabId } = (await request('tab_create', { url: 'https://app.test/new' })).result;
  const capturing = request('network_start', { tabId });
  await new Promise(resolve => setImmediate(resolve));
  tabs.get(tabId).url = 'https://app.test/new';
  assert.equal((await capturing).result.capturing, true);
});

test('review mode denies unauthorized actions and keeps network captures tab-scoped', async t => {
  const { request, decide, browser, panelMessage } = await share(t);
  await request('connect');
  assert.equal((await decide('approve')).result.permission, 'per_action');
  assert.equal(await request('pointer_click', { target: 'control' }), undefined);
  assert.equal((await panelMessage('status')).approval.op, 'pointer_click');
  assert.match((await decide('deny')).error, /denied/);
  await request('tab_create', { url: 'https://app.test/work' });
  assert.match((await decide('deny')).error, /denied/);
  assert.equal((await request('tab_list')).result.length, 1);
  await request('tab_create', { url: 'https://app.test/work' });
  const { tabId } = (await decide('approve')).result;
  assert.equal(await request('network_start', { tabId }), undefined);
  assert.equal((await decide('approve')).result.capturing, true);
  const http = {
    tabId, frameId: 0, type: 'xmlhttprequest', url: 'https://api.test/orders?token=secret#fragment',
    method: 'GET', documentUrl: 'https://app.test/work', timeStamp: 100,
  };
  browser.webRequest.onBeforeRequest.emit({ ...http, tabId: 2, requestId: 'other-tab' });
  browser.webRequest.onBeforeRequest.emit({ ...http, frameId: 1, requestId: 'child-frame' });
  browser.webRequest.onBeforeRequest.emit({ ...http, requestId: 'failure' });
  browser.webRequest.onErrorOccurred.emit({ ...http, requestId: 'failure', timeStamp: 115, error: 'NS_ERROR_FAILURE' });
  browser.webRequest.onBeforeRequest.emit({ ...http, requestId: 'http-error' });
  browser.webRequest.onCompleted.emit({ ...http, requestId: 'http-error', timeStamp: 122, statusCode: 503 });
  const capture = (await request('network_read', { tabId })).result;
  assert.equal(capture.requests.length, 2);
  assert.equal(capture.requests[0].state, 'failed');
  assert.equal(capture.requests[1].status, 503);
  assert.equal(capture.requests[1].durationMs, 22);
  assert.equal(capture.requests[1].url, 'https://api.test/orders');

  browser.webRequest.onBeforeRequest.emit({ ...http, requestId: 'pending' });
  browser.webRequest.onBeforeRequest.emit({
    ...http, requestId: 'cross-origin', type: 'main_frame', url: 'https://other.test/',
  });
  assert.equal((await request('network_read', { tabId })).result.capturing, false);
  const stopped = (await request('network_stop', { tabId, limit: 1 })).result;
  assert.equal(stopped.retained, 3);
  assert.equal(stopped.requests.length, 1);
  assert.equal(stopped.requests[0].state, 'incomplete');
  assert.equal((await panelMessage('status')).approval, undefined);
  assert.equal(await request('tab_close', { tabId }), undefined);
  assert.equal((await decide('approve')).result.status, 'closed');
  assert.deepEqual(Array.from((await request('tab_list')).result, tab => tab.tabId), [1]);
  browser.tabs.onUpdated.emit(1, { status: 'loading' });
  assert.equal((await panelMessage('status')).state, 'off');
});

test('asking before button clicks lets typing and links through', async t => {
  const { request, decide, panelMessage, pagePorts, tabs, browser } = await share(t);
  await request('connect');
  assert.equal((await decide('ask_on_click')).result.permission, 'ask_on_click');
  assert.equal((await request('type', { target: 'title', text: 'Hello' })).error, undefined);
  assert.equal((await panelMessage('status')).approval, undefined);
  for (const op of ['click', 'pointer_click']) {
    assert.equal(await request(op, { target: 'post' }), undefined);
    assert.equal((await panelMessage('status')).approval.op, op);
    assert.match((await decide('deny')).error, /denied/);
  }
  const page = pagePorts.get(1);
  page.handlers.prepare = message => page.onMessage.emit({ id: message.id, result: { label: 'Docs', opensOnly: true } });
  assert.equal((await request('click', { target: 'docs' })).result.status, 'clicked');
  tabs.get(1).url = 'https://app.test/docs';
  browser.tabs.onUpdated.emit(1, { url: tabs.get(1).url });
  assert.equal((await panelMessage('status')).state, 'connected');
});

test('asking before clicks also covers sites the agent has not opened yet', async t => {
  const { request, decide, panelMessage } = await share(t);
  await request('connect');
  await decide('ask_on_click');
  assert.equal((await request('tab_create', { url: 'https://app.test/work' })).error, undefined);
  assert.equal(await request('tab_create', { url: 'https://other.test/' }), undefined);
  assert.equal((await panelMessage('status')).approval.label, 'https://other.test/');
  assert.match((await decide('deny')).error, /denied/);
  assert.equal(await request('tab_create', { url: 'https://other.test/' }), undefined);
  assert.equal((await decide('approve')).error, undefined);
  assert.equal((await request('tab_create', { url: 'https://other.test/again' })).error, undefined);
});

test('status lists what the agent did in each tab', async t => {
  const { request, decide, panelMessage } = await share(t);
  await request('connect');
  await decide('ask_on_click');
  const history = async tabId => (await panelMessage('status')).tabs.find(tab => tab.tabId === tabId).history
    .map(({ op, label, state }) => [op, label, state].join(' '));
  const { tabId } = (await request('tab_create', { url: 'https://app.test/work' })).result;
  await request('type', { tabId, target: 'title', text: 'private text' });
  await request('click', { target: 'post' });
  assert.deepEqual(Array.from(await history(1)), ['click Save asking']);
  await decide('deny');
  assert.deepEqual(Array.from(await history(1)), ['click Save denied']);
  assert.deepEqual(Array.from(await history(tabId)), ['type Save done', 'tab_create  done']);
  assert.equal(JSON.stringify(await panelMessage('status')).includes('private text'), false);
  assert.equal('history' in (await request('tab_list')).result[0], false);
  for (let count = 0; count < 12; count += 1) await request('scroll', { deltaY: 10 });
  assert.equal((await history(1)).length, 8);
  await panelMessage('release');
  assert.equal((await history(1)).length, 0);
});

test('an approval window opens only while no sidebar is open', async t => {
  const { request, decide, browser } = await share(t);
  await request('connect');
  assert.equal(browser.windows.opened.length, 1);
  await decide('approve');
  assert.deepEqual(browser.windows.removed, [101]);
  const port = { ...makePort(), name: 'sidebar', sender: { url: panel } };
  browser.runtime.onConnect.emit(port);
  await request('scroll', { deltaY: 10 });
  await decide('approve');
  assert.equal(browser.windows.opened.length, 1);
  port.onDisconnect.emit();
  await request('scroll', { deltaY: 10 });
  assert.equal(browser.windows.opened.length, 2);
});

test('adding time reaches shared pages and stops at an hour', async t => {
  const { panelMessage, pageEvents } = await share(t);
  const before = (await panelMessage('status')).expiresAt;
  await panelMessage('extend');
  const { expiresAt } = await panelMessage('status');
  assert.equal(expiresAt, before + 15 * 60_000);
  assert.equal(pageEvents.findLast(event => event.op === 'extend').args.expiresAt, expiresAt);
  for (let count = 0; count < 5; count += 1) await panelMessage('extend');
  const extended = await panelMessage('status');
  assert.ok(extended.expiresAt <= Date.now() + 60 * 60_000);
  assert.equal(extended.canExtend, false);
});

test('disconnecting a client keeps the tab shared for another one', async t => {
  const { request, decide, panelMessage, host } = await share(t);
  await request('connect');
  await decide('session');
  const { tabId } = (await request('tab_create', { url: 'https://app.test/work' })).result;
  await panelMessage('release');
  assert.equal((await panelMessage('status')).state, 'waiting');
  host.onMessage.emit({ kind: 'closed', clientId: 'approved-client' });
  assert.equal((await panelMessage('status')).state, 'waiting');
  assert.match((await request('snapshot')).error, /Approve/);
  assert.equal(await request('connect', { label: 'Second' }, 'second-client'), undefined);
  assert.equal((await decide('session')).result.status, 'connected');
  assert.match((await request('snapshot', { tabId }, 'second-client')).error, /tab ID/);
  assert.deepEqual(Array.from((await request('tab_list', {}, 'second-client')).result, tab => tab.tabId), [1]);
});

test('typing reports what the field held and waiting can look for a control', async t => {
  const { request, decide, pagePorts, pageEvents } = await share(t);
  await request('connect');
  await decide('session');
  const page = pagePorts.get(1);
  page.handlers.typed_state = message =>
    page.onMessage.emit({ id: message.id, result: { matchesText: false, length: 3, text: 'Hel' } });
  const typed = (await request('type', { target: 'title', text: 'Hello' })).result;
  assert.equal(typed.matchesText, false);
  assert.equal(typed.text, 'Hel');
  page.handlers.typed_state = message => page.onMessage.emit({ id: message.id, result: null });
  assert.equal((await request('type', { target: 'title', text: 'Hello' })).result.matchesText, null);
  await request('wait', { controlContains: 'Post' });
  assert.equal(pageEvents.findLast(event => event.op === 'ready').args.controlContains, 'Post');
});

test('snapshot filters reach the page and invalid ones are rejected', async t => {
  const { request, decide, pageEvents } = await share(t);
  await request('connect');
  await decide('session');
  await request('snapshot', { match: ['title', 'post'], mainOnly: true });
  const { args } = pageEvents.findLast(event => event.op === 'snapshot');
  assert.deepEqual(Array.from(args.match), ['title', 'post']);
  assert.equal(args.mainOnly, true);
  for (const match of ['post', [], [' '], [1], Array(9).fill('post')]) {
    assert.match((await request('snapshot', { match })).error, /1 to 8/);
  }
});

test('a second client learns who holds the shared tab', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zen-host-'));
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = dir;
  const script = fileURLToPath(new URL('../bridge/native-host.mjs', import.meta.url));
  const host = spawn(process.execPath, [script, 'manifest', 'zen-agent-bridge@local.invalid'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let first;
  t.after(async () => {
    first?.socket.destroy();
    host.kill();
    if (runtimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = runtimeDir;
    await rm(dir, { recursive: true, force: true });
  });
  const messages = [];
  let wake;
  readFrames(host.stdout, {
    native: true,
    onMessage(message) { messages.push(message); wake?.(); },
    onInvalid: () => assert.fail('The host sent an invalid frame.'),
  });
  async function received(kind) {
    while (!messages.some(message => message.kind === kind)) await new Promise(resolve => { wake = resolve; });
    return messages.find(message => message.kind === kind);
  }

  await received('ready');
  const { discoverBridge } = await import('../bridge/client.mjs');
  first = await discoverBridge();
  await assert.rejects(discoverBridge(), /reserved by another client/);
  const connecting = first.request('connect', { label: 'Open\u202ECode\n' });
  const { id, clientId } = await received('request');
  await assert.rejects(discoverBridge(), /reserved by OpenCode, which has not been approved/);
  writeFrame(host.stdin, { kind: 'response', id, clientId, result: { status: 'connected' } }, true);
  await connecting;
  await assert.rejects(discoverBridge(), /connected to OpenCode since \d{2}:\d{2} \(last request at \d{2}:\d{2}\)\. .*zen_disconnect/);

  const reading = first.request('snapshot', {});
  writeFrame(host.stdin, { kind: 'release', clientId, reason: 'The user disconnected this client in Zen.' }, true);
  await assert.rejects(reading, /user disconnected this client/);
  assert.match(first.endReason(), /user disconnected/);
  first = await discoverBridge();
  const waiting = first.request('connect', { label: 'Codex' });
  writeFrame(host.stdin, { kind: 'ended', reason: 'Sharing expired.' }, true);
  host.stdin.end();
  await assert.rejects(waiting, /Sharing expired/);
});

test('the stdio MCP server advertises the new tools and requires connection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zen-mcp-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input');
  const output = join(dir, 'output');
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'zen_tab_create', arguments: { url: 'https://app.test/' } } },
  ];
  await writeFile(input, messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join(''));
  const stdin = await open(input, 'r');
  const stdout = await open(output, 'w');
  try {
    const script = fileURLToPath(new URL('../bridge/mcp.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [script], { stdio: [stdin.fd, stdout.fd, 'inherit'], timeout: 5_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
  } finally {
    await Promise.all([stdin.close(), stdout.close()]);
  }
  const responses = (await readFile(output, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const { tools } = responses.find(response => response.id === 2).result;
  const names = new Set(tools.map(tool => tool.name));
  ['zen_pointer_click', 'zen_select_text', 'zen_scroll', 'zen_wait', 'zen_tab_create', 'zen_tab_list', 'zen_tab_focus', 'zen_tab_reload', 'zen_tab_close',
    'zen_network_start', 'zen_network_read', 'zen_network_stop'].forEach(name => {
    assert.ok(names.has(name), `Missing ${name}`);
  });
  const { result } = responses.find(response => response.id === 3);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /zen_connect/);
});
