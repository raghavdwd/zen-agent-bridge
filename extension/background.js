const HOST = 'local.zen_agent_bridge';
const SHARE_TIME = 15 * 60_000;
const MAX_SHARE_TIME = 60 * 60_000;
const APPROVAL_TIME = 42_000;
const MAX_MANAGED_TABS = 8;
const HISTORY_LIMIT = 8;
const READ_OPS = new Set(['tab_list', 'snapshot', 'wait', 'network_read']);
const READ_LIMIT = 8;
const QUEUE_LIMIT = 16;
const QUEUE_TIMEOUT = 25_000;
const READY_TIMEOUT = 8_000;
const NAVIGATION_SETTLE = 300;
const EMPTY_SNAPSHOT_GRACE = 1_200;
const PANEL = browser.runtime.getURL('sidebar.html');
const sidebars = new Set();
let session;
let notice = '';
let approvalWindow;

function updateBadge() {
  const badge = session?.work?.approval ? '!' : session?.work || session?.reads.size || session?.queue.length ? '…' : session ? 'ON' : '';
  browser.action.setBadgeText({ text: badge }).catch(() => {});
  browser.action.setBadgeBackgroundColor({ color: badge === '!' ? '#925400' : '#246251' }).catch(() => {});
}

function isPanel(url) {
  return url?.split(/[?#]/)[0] === PANEL;
}

function openApprovalWindow() {
  if (sidebars.size || approvalWindow) return;
  approvalWindow = browser.windows.create({ url: `${PANEL}?window`, type: 'popup', width: 380, height: 560 });
  approvalWindow.catch(() => { approvalWindow = undefined; });
}

function closeApprovalWindow() {
  const opened = approvalWindow;
  approvalWindow = undefined;
  opened?.then(({ id }) => browser.windows.remove(id)).catch(() => {});
}

function recordActivity(tab, work) {
  work.entry = { op: work.op, state: 'running', at: Date.now() };
  tab.history = [work.entry, ...(tab.history ?? [])].slice(0, HISTORY_LIMIT);
}

function respond(current, request, result, error) {
  try {
    current.host?.postMessage({ kind: 'response', id: request.id, clientId: request.clientId, result, error });
  } catch {
    endSession(current, 'The local connection closed.');
  }
}

function settleRequests(current, message) {
  clearTimeout(current.work?.timeout);
  closeApprovalWindow();
  if (current.work) {
    const work = current.work;
    if (work.clickPending && work.tab.navigation !== work.clickNavigation) {
      respond(current, work, {
        status: 'navigated',
        clickConfirmed: false,
        sharingEnded: true,
        acknowledgement: 'navigation_observed',
        verification: work.expect ? 'unavailable' : 'not_requested',
        effectVerified: false,
      });
    } else {
      respond(current, work, undefined, message);
    }
    if (work.page !== work.tab?.page) work.page?.disconnect();
  }
  for (const read of current.reads.values()) {
    clearTimeout(read.timeout);
    respond(current, read, undefined, message);
  }
  current.reads.clear();
  for (const work of current.queue.splice(0)) {
    clearTimeout(work.timeout);
    respond(current, work, undefined, message);
  }
  current.work = undefined;
}

function endSession(current, message) {
  if (!current || session !== current) return;
  session = undefined;
  notice = message;
  clearTimeout(current.expiry);
  clearTimeout(current.startup);
  settleRequests(current, message);
  current.page?.disconnect();
  for (const tab of current.tabs.values()) tab.page?.disconnect();
  current.tabs.clear();
  try {
    current.host?.postMessage({ kind: 'ended', reason: message });
  } catch {
    // The companion may already be gone.
  }
  current.host?.disconnect();
  updateBadge();
}

function releaseClient(current) {
  if (!current?.client) throw new Error('No client is connected.');
  const reason = 'The user disconnected this client in Zen.';
  const clientId = current.client.id;
  settleRequests(current, reason);
  current.host.postMessage({ kind: 'release', clientId, reason });
  current.client = undefined;
  current.activity = undefined;
  current.network = undefined;
  current.lastRequestAt = undefined;
  // the next client must not inherit tabs opened by this one
  for (const tab of current.tabs.values()) tab.page?.disconnect();
  current.tabs.clear();
  current.history = undefined;
  if (!current.page) {
    endSession(current, 'Sharing stopped because the page was changing. Share the tab again.');
    return;
  }
  void current.page.request('idle').catch(() => {});
  updateBadge();
}

function canNavigate(current) {
  return Boolean(current.client && current.client.permission !== 'per_action');
}

function needsApproval(current, work) {
  const { permission } = current.client;
  if (permission === 'session') return false;
  if (permission === 'per_action') return true;
  if (work.op === 'tab_create') return !current.client.origins.has(new URL(work.args.url).origin);
  return ['click', 'pointer_click'].includes(work.op) && !work.args.control.opensOnly;
}

function finish(current, work, result, error) {
  if (session !== current || !hasWork(current, work)) return;
  clearTimeout(work.timeout);
  if (work.approval) closeApprovalWindow();
  if (work.entry) work.entry.state = work.denied ? 'denied' : error ? 'failed' : 'done';
  if (work.readOnly) current.reads.delete(work.id);
  else current.work = undefined;
  respond(current, work, result, error);
  updateBadge();
  void Promise.resolve().then(() => drainQueue(current));
}

function controlConflict(left, right) {
  return left?.usesControls && right.usesControls && left.tabId === right.tabId;
}

function drainQueue(current) {
  if (session !== current || Date.now() >= current.expiresAt) return;
  for (let index = 0; index < current.queue.length;) {
    const work = current.queue[index];
    const earlier = current.queue.slice(0, index);
    const conflicts = controlConflict(current.work, work) ||
      [...current.reads.values()].some(active => controlConflict(active, work)) ||
      earlier.some(pending => controlConflict(pending, work) || (!pending.readOnly && !work.readOnly));
    if ((work.readOnly ? current.reads.size >= READ_LIMIT : current.work) || conflicts) {
      index += 1;
      continue;
    }
    current.queue.splice(index, 1);
    clearTimeout(work.timeout);
    void runRequest(current, work);
  }
}

class PageTransportError extends Error {}

function openPage(tabId) {
  const port = browser.tabs.connect(tabId, { frameId: 0, name: 'zen-agent-page' });
  const pending = new Map();

  function disconnect() {
    port.disconnect();
    for (const complete of pending.values()) complete({}, new PageTransportError('The shared page closed or navigated.'));
  }

  port.onMessage.addListener(message => {
    pending.get(message.id)?.(message);
  });
  port.onDisconnect.addListener(disconnect);

  function request(op, args) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => complete({}, new PageTransportError('The shared page did not respond.')), 4_000);

      function complete({ result, error }, transportError) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (transportError || error) reject(transportError ?? new Error(error));
        else resolve(result);
      }

      pending.set(id, complete);
      try {
        port.postMessage({ id, op, args });
      } catch {
        complete({}, new PageTransportError('The shared page is unavailable.'));
      }
    });
  }

  return { port, request, disconnect };
}

function askApproval(current, work, approval) {
  if (!isWorking(current, work)) return;
  work.approval = approval;
  if (work.entry) work.entry.state = 'asking';
  work.deadline = Date.now() + APPROVAL_TIME;
  work.timeout = setTimeout(() => finish(current, work, undefined, 'Approval in Zen expired.'), APPROVAL_TIME);
  updateBadge();
  openApprovalWindow();
}

function webUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2_048) {
    throw new Error('Use an HTTP or HTTPS URL without credentials, up to 2,048 characters.');
  }
  return url;
}

function sharedTab(current, tabId = current.tabId) {
  if (tabId === current.tabId) return current;
  const tab = current.tabs.get(tabId);
  if (!tab) throw new Error('Use a tab ID returned by Zen for this sharing session.');
  return tab;
}

function hasWork(current, work) {
  return work.readOnly ? current.reads.get(work.id) === work : current.work === work;
}

function isWorking(current, work) {
  return session === current && hasWork(current, work) && Date.now() < current.expiresAt;
}

function closePage(tab, keepPage) {
  const page = tab.page;
  tab.opening = undefined;
  tab.page = undefined;
  if (page !== keepPage) page?.disconnect();
}

function trackPage(current, tab, page, url) {
  tab.page = page;
  page.url = url;
  page.port.onDisconnect.addListener(() => {
    if (tab.page !== page) return;
    tab.page = undefined;
    if (tab === current && !canNavigate(current)) {
      if (current.work?.clickPending) {
        setTimeout(() => endSession(current, 'The shared page closed or navigated.'), 650);
      } else {
        endSession(current, 'The shared page closed or navigated.');
      }
    }
  });
}

async function inspectTab(tab) {
  const info = await browser.tabs.get(tab.tabId);
  if (info.incognito || !info.url || !/^https?:\/\//i.test(info.url) ||
      (tab.origin && new URL(info.url).origin !== tab.origin)) {
    throw new Error('This tab is outside its shared web origin or is still opening.');
  }
  tab.seenOrigin = true;
  return info;
}

function pause(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForTab(current, work, deadline, { complete = true, urlContains } = {}) {
  const { tab } = work;
  while (isWorking(current, work) && canOpenPage(current, tab)) {
    const info = await browser.tabs.get(tab.tabId);
    const opening = !info.url || (tab !== current && !tab.seenOrigin && info.url === 'about:blank');
    if (info.incognito || (!opening && (!/^https?:\/\//i.test(info.url) || new URL(info.url).origin !== tab.origin))) {
      throw new Error('This tab is outside its shared web origin.');
    }
    if (!opening) tab.seenOrigin = true;
    if (!opening && (!urlContains || info.url.includes(urlContains)) &&
        (!complete || (info.status === 'complete' && Date.now() - (tab.changedAt ?? 0) >= NAVIGATION_SETTLE))) {
      return info;
    }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the shared tab to reach the requested state.');
    await pause(100);
  }
  throw new Error('The tab or request is no longer shared.');
}

function canOpenPage(current, tab) {
  return session === current && Date.now() < current.expiresAt &&
    (tab === current || current.tabs.get(tab.tabId) === tab);
}

function renderActivity(current, page) {
  if (current.activity && page) {
    void page.request('activity', { op: current.activity }).catch(() => {});
  }
}

function announceActivity(current, op) {
  current.activity = op;
  renderActivity(current, current.page);
  for (const tab of current.tabs.values()) renderActivity(current, tab.page);
}

async function attachPage(current, tab, info) {
  if (!canOpenPage(current, tab)) throw new Error('The tab is no longer shared.');
  if (tab.opening?.url === info.url) return tab.opening.ready;
  if (tab.page?.url === info.url) return tab.page;
  closePage(tab);
  const opening = { url: info.url };
  tab.opening = opening;
  opening.ready = (async () => {
    await browser.scripting.executeScript({ target: { tabId: tab.tabId }, files: ['page.js'] });
    if (!canOpenPage(current, tab) || tab.opening !== opening) throw new Error('The shared page changed.');
    const page = openPage(tab.tabId);
    trackPage(current, tab, page, info.url);
    try {
      const handshake = await page.request('begin', { url: info.url, expiresAt: current.expiresAt });
      page.documentId = handshake?.documentId;
      if (tab.page !== page || !canOpenPage(current, tab)) throw new Error('The shared page changed.');
      renderActivity(current, page);
      return page;
    } catch (error) {
      if (tab.page === page) closePage(tab);
      throw error;
    }
  })();
  try {
    return await opening.ready;
  } finally {
    if (tab.opening === opening) tab.opening = undefined;
  }
}

async function restoreActivity(current, tab) {
  if (!current.activity) return;
  try {
    const info = await inspectTab(tab);
    if (info.status === 'complete') await attachPage(current, tab, info);
  } catch {
    // Page access can disappear during a navigation.
  }
}

async function pageFor(current, work, tab, info, allowLoading = false) {
  if (tab === current && !canNavigate(current)) {
    if (!current.page) throw new PageTransportError('The shared page closed or navigated.');
    return current.page;
  }
  info ??= await inspectTab(tab);
  if (info.status === 'loading' && !allowLoading) throw new Error('This tab is still loading. Try again when it finishes.');
  if (!isWorking(current, work)) throw new Error('The request is no longer active.');
  const page = await attachPage(current, tab, info);
  if (!isWorking(current, work)) throw new Error('The request is no longer active.');
  return page;
}

function isPageChange(error) {
  return error instanceof PageTransportError || [
    'The shared page changed.', 'This page is no longer shared.', 'The tab changed before sharing could start.',
  ].includes(error.message);
}

async function pageForScroll(current, work) {
  const deadline = Date.now() + READY_TIMEOUT;
  const { tab, args } = work;
  while (isWorking(current, work)) {
    const info = await waitForTab(current, work, deadline, { complete: false });
    const navigation = tab.navigation;
    try {
      const page = await pageFor(current, work, tab, info, true);
      if (args.target && page !== work.page) throw new Error('The page changed. Get a new viewport snapshot to target this scroll.');
      const previousDocument = (info.status === 'loading' || tab.reloadPending) && page.documentId === tab.loadingDocument;
      if (!previousDocument && await page.request('scroll_ready')) return page;
    } catch (error) {
      if (!isPageChange(error) && navigation === tab.navigation) throw error;
    }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the tab to become scrollable.');
    await pause(100);
  }
  throw new Error('The scroll request is no longer active.');
}

async function readReadyPage(current, work, args) {
  const timeout = work.op === 'wait' && Number.isInteger(args.timeoutMs)
    ? Math.max(250, Math.min(15_000, args.timeoutMs)) : READY_TIMEOUT;
  const deadline = Date.now() + timeout;
  const timeoutError = 'Timed out waiting for the shared page to reach the requested state.';
  work.timeout = setTimeout(() => finish(current, work, undefined, timeoutError), timeout);
  const urlContains = work.op === 'wait' && typeof args.urlContains === 'string' ? args.urlContains.slice(0, 512) : undefined;
  const textContains = work.op === 'wait' && typeof args.textContains === 'string' ? args.textContains.slice(0, 512) : undefined;
  const controlContains = work.op === 'wait' && typeof args.controlContains === 'string' ? args.controlContains.slice(0, 100) : undefined;
  while (isWorking(current, work)) {
    const info = await waitForTab(current, work, deadline, { urlContains });
    const navigation = work.tab.navigation;
    try {
      const page = await pageFor(current, work, work.tab, info);
      const ready = await page.request('ready', { textContains, controlContains, viewport: args.scope !== 'page' });
      if (ready && isWorking(current, work) && navigation === work.tab.navigation) {
        if (work.op === 'wait') return { tabId: work.tab.tabId, url: info.url, status: 'ready' };
        const result = await page.request('snapshot', {
          include: args.include === 'text' || args.include === 'controls' ? args.include : 'both',
          maxChars: Number.isInteger(args.maxChars) ? Math.max(1, Math.min(14_000, args.maxChars)) : 14_000,
          scope: args.scope === 'page' ? 'page' : 'viewport',
          match: args.match,
          mainOnly: args.mainOnly === true,
        });
        const emptyWhileSettling = (result.text !== undefined || result.controls !== undefined) &&
          !result.text && !result.controls?.length && Date.now() - (work.tab.changedAt ?? 0) < EMPTY_SNAPSHOT_GRACE;
        if (!emptyWhileSettling && navigation === work.tab.navigation) return { ...result, tabId: work.tab.tabId };
      }
    } catch (error) {
      if (!isPageChange(error) && navigation === work.tab.navigation) throw error;
    }
    if (Date.now() >= deadline) throw new Error(timeoutError);
    await pause(100);
  }
  throw new Error('The tab or request is no longer shared.');
}

async function executeClick(current, work) {
  const { tab, args, page } = work;
  work.clickPending = true;
  work.clickNavigation = tab.navigation;
  tab.changedAt = Date.now();
  let result;
  try {
    result = await page.request('execute', args);
  } catch (error) {
    if (!(error instanceof PageTransportError)) throw error;
    for (let attempt = 0; attempt < 6 && isWorking(current, work); attempt += 1) {
      if (tab.navigation !== work.clickNavigation) {
        result = { status: 'navigated', clickConfirmed: false };
        break;
      }
      await pause(100);
    }
    if (!result) throw new Error('The click result could not be confirmed. Inspect the tab before retrying.');
  } finally {
    work.clickPending = false;
    if (page !== tab.page) page.disconnect();
  }
  const acknowledgement = result.status === 'clicked' ? 'event_dispatched' : 'navigation_observed';
  const verification = work.expect ? await verifyClick(current, work) : 'not_requested';
  return { ...result, acknowledgement, verification, effectVerified: verification === 'matched' };
}

async function verifyClick(current, work) {
  const { expect, args, tab } = work;
  const deadline = Date.now() + expect.timeoutMs;
  while (isWorking(current, work) && Date.now() < deadline) {
    try {
      if (expect.pressed !== undefined && (tab.page !== work.page || !work.page)) return 'unavailable';
      if (expect.pressed !== undefined) {
        const pressed = await work.page.request('click_state', { target: args.target });
        if (pressed === null) return 'unavailable';
        if (pressed !== expect.pressed) {
          await pause(150);
          continue;
        }
      }
      if (!expect.textContains) return 'matched';
      let page = tab.page;
      if (page !== work.page || tab.navigation !== work.clickNavigation) {
        const info = await waitForTab(current, work, deadline);
        page = await pageFor(current, work, tab, info);
      }
      if (await page.request('ready', { textContains: expect.textContains, viewport: true })) return 'matched';
    } catch (error) {
      if (Date.now() >= deadline) break;
      if (!(error instanceof PageTransportError)) return 'unavailable';
    }
    await pause(150);
  }
  return 'timeout';
}

async function execute(current, work) {
  if (!isWorking(current, work)) return;
  const { op, args, tab, page } = work;
  let result;
  switch (op) {
    case 'click':
    case 'pointer_click':
    case 'type':
    case 'select_text':
      await page.request('preview', { type: op, target: args.target });
      await pause(160);
      if (isWorking(current, work)) {
        result = op === 'click' || op === 'pointer_click'
          ? await executeClick(current, work) : await page.request('execute', args);
        if (op === 'type') {
          // rich text editors can rewrite their content just after input
          await pause(200);
          const typed = await page.request('typed_state', { target: args.target }).catch(() => null);
          result = { ...result, matchesText: null, ...typed };
        }
      }
      break;
    case 'scroll': {
      const scrollPage = await pageForScroll(current, work);
      if (!isWorking(current, work)) return;
      await scrollPage.request('preview', { type: op, target: args.target });
      await pause(160);
      if (!isWorking(current, work)) return;
      tab.changedAt = Date.now();
      result = await scrollPage.request('execute', args);
      break;
    }
    case 'tab_create': {
      if (current.tabs.size >= MAX_MANAGED_TABS) throw new Error('Close an agent-created tab before opening another.');
      const url = webUrl(args.url);
      const created = await browser.tabs.create({ windowId: current.windowId, url: url.href, active: args.active });
      if (!isWorking(current, work)) {
        await browser.tabs.remove(created.id).catch(() => {});
        return;
      }
      const createdTab = { tabId: created.id, origin: url.origin, changedAt: Date.now() };
      current.tabs.set(created.id, createdTab);
      current.client.origins.add(url.origin);
      recordActivity(createdTab, work);
      void restoreActivity(current, createdTab);
      result = { tabId: created.id, url: url.href };
      break;
    }
    case 'tab_focus': {
      const info = await browser.tabs.update(tab.tabId, { active: true });
      if (isWorking(current, work)) await browser.windows.update(info.windowId, { focused: true });
      result = { tabId: tab.tabId, status: 'focused' };
      break;
    }
    case 'tab_reload':
      await waitForTab(current, work, Date.now() + READY_TIMEOUT, { complete: false });
      if (!isWorking(current, work)) return;
      tab.loadingDocument = tab.page?.documentId;
      tab.reloadPending = true;
      try {
        await browser.tabs.reload(tab.tabId);
      } catch (error) {
        tab.reloadPending = false;
        throw error;
      }
      result = { tabId: tab.tabId, status: 'reloading' };
      break;
    case 'tab_close':
      await browser.tabs.remove(tab.tabId);
      result = { tabId: tab.tabId, status: 'closed' };
      break;
    case 'network_start':
      await waitForTab(current, work, Date.now() + READY_TIMEOUT, { complete: false });
      if (!await browser.permissions.contains({ origins: ['http://*/*', 'https://*/*'] })) {
        throw new Error('Enable website access for Zen Agent Bridge in Zen’s extension permissions to capture network requests.');
      }
      if (!isWorking(current, work)) return;
      tab.network = { capturing: true, requests: new Map(), entries: [], dropped: 0 };
      result = { tabId: tab.tabId, capturing: true };
      break;
  }
  finish(current, work, result);
}

async function describeTabs(current) {
  const tabs = await Promise.all([current, ...current.tabs.values()].map(async tab => {
    const info = await browser.tabs.get(tab.tabId).catch(() => null);
    if (!info) return null;
    const url = info.url && /^https?:\/\//i.test(info.url) ? new URL(info.url) : null;
    const pinnedPage = tab === current && !canNavigate(current);
    const accessible = Boolean(url && (pinnedPage ? info.url === current.url : url.origin === tab.origin));
    return {
      tabId: tab.tabId,
      sharedByUser: tab === current,
      accessible,
      active: info.active,
      status: info.status,
      ...(accessible && { url: info.url.slice(0, 2_048), title: info.title?.slice(0, 300) }),
    };
  }));
  return tabs.filter(Boolean);
}

function handleRequest(current, request) {
  if (session !== current || !current.ready) return;
  if (Date.now() >= current.expiresAt) {
    endSession(current, 'Sharing expired.');
    return;
  }
  const pairing = request.op === 'connect';
  if ((pairing && current.client) || (!pairing && current.client?.id !== request.clientId)) {
    respond(current, request, undefined, 'Approve this client’s connection in Zen first.');
    return;
  }
  if (pairing && (current.work?.op === 'connect' || current.queue.some(work => work.op === 'connect'))) {
    respond(current, request, undefined, 'A connection request is already waiting for approval in Zen.');
    return;
  }

  current.lastRequestAt = Date.now();
  const { op } = request;
  const args = request.args || {};
  const readOnly = READ_OPS.has(op);
  const tabId = args.tabId ?? current.tabId;
  const usesControls = (op === 'snapshot' && args.include !== 'text') || (op === 'scroll' && args.target !== undefined) ||
    ['click', 'pointer_click', 'type', 'select_text'].includes(op);
  if (current.queue.length >= QUEUE_LIMIT) {
    respond(current, request, undefined, 'The Zen request queue is full.');
    return;
  }
  const work = { id: request.id, clientId: request.clientId, op, input: args, readOnly, tabId, usesControls };
  work.timeout = setTimeout(() => {
    const index = current.queue.indexOf(work);
    if (index === -1) return;
    current.queue.splice(index, 1);
    respond(current, work, undefined, 'The request expired while waiting in the Zen queue.');
    updateBadge();
    drainQueue(current);
  }, QUEUE_TIMEOUT);
  current.queue.push(work);
  drainQueue(current);
}

async function runRequest(current, work) {
  const { op, input: args, readOnly } = work;
  const pairing = op === 'connect';
  if (readOnly) current.reads.set(work.id, work);
  else current.work = work;
  updateBadge();
  if (!pairing) announceActivity(current, op);
  try {
    if (pairing) {
      const label = String(args.label || 'Local MCP client').slice(0, 60);
      askApproval(current, work, { op: 'connect', label });
      return;
    }
    if (op === 'tab_list') {
      finish(current, work, await describeTabs(current));
      return;
    }
    if (op === 'tab_create') {
      if (typeof args.url !== 'string' || (args.active !== undefined && typeof args.active !== 'boolean')) {
        throw new Error('The tab arguments are invalid.');
      }
      work.args = { url: webUrl(args.url).href, active: args.active ?? false };
      if (!needsApproval(current, work)) await execute(current, work);
      else askApproval(current, work, { op, label: work.args.url });
      return;
    }
    work.tab = sharedTab(current, args.tabId);
    const { tab } = work;
    recordActivity(tab, work);
    if (op === 'snapshot' && args.match !== undefined && (!Array.isArray(args.match) || !args.match.length || args.match.length > 8 ||
        args.match.some(value => typeof value !== 'string' || !value.trim() || value.length > 100))) {
      throw new Error('Pass 1 to 8 label strings to match, up to 100 characters each.');
    }
    if (op === 'snapshot' || op === 'wait') {
      finish(current, work, await readReadyPage(current, work, args));
      return;
    }
    if (op === 'scroll') {
      if (!Number.isInteger(args.deltaY) || args.deltaY === 0 || Math.abs(args.deltaY) > 2_000) {
        throw new Error('Use a signed scroll distance from 1 to 2,000 pixels.');
      }
      const { deltaY, target } = args;
      const direction = deltaY > 0 ? 'down' : 'up';
      work.entry.label = direction;
      let control;
      if (target !== undefined) {
        if (typeof target !== 'string' || !target) throw new Error('Use a control ID from the latest viewport snapshot.');
        const info = await waitForTab(current, work, Date.now() + READY_TIMEOUT);
        work.page = await pageFor(current, work, tab, info);
        control = await work.page.request('prepare', { target, type: op });
      }
      work.args = { deltaY, target, control, type: op };
      if (!needsApproval(current, work)) await execute(current, work);
      else {
        askApproval(current, work, {
          op,
          label: `Scroll ${direction} ${Math.abs(deltaY)} pixels${control ? ` near ${control.label}` : ''}`,
          site: work.page?.url ?? (tab === current ? current.url : tab.origin),
        });
      }
      return;
    }
    if (['click', 'pointer_click', 'type', 'select_text'].includes(op)) {
      work.page = await pageFor(current, work, tab);
      if (!isWorking(current, work)) return;
      const { target, text } = args;
      if (typeof target !== 'string' || (op === 'type' && (typeof text !== 'string' || text.length > 2_000))) {
        throw new Error('The action arguments are invalid.');
      }
      if (op === 'select_text' && text !== undefined &&
          (typeof text !== 'string' || !text.length || text.length > 2_000 || text.includes('\0'))) {
        throw new Error('Pass up to 2,000 characters of text to select, or omit text to select the whole editor.');
      }
      const control = await work.page.request('prepare', { target, type: op });
      work.args = { target, text, control, type: op };
      work.entry.label = control.label;
      if ((op === 'click' || op === 'pointer_click') && args.expect !== undefined) {
        const { pressed, textContains, timeoutMs } = args.expect ?? {};
        if ((pressed === undefined && textContains === undefined) ||
            (pressed !== undefined && typeof pressed !== 'boolean') ||
            (textContains !== undefined && (typeof textContains !== 'string' || !textContains.trim() || textContains.length > 512))) {
          throw new Error('Set an expected pressed state or up to 512 characters of visible text.');
        }
        work.expect = { pressed, textContains, timeoutMs: Number.isInteger(timeoutMs)
          ? Math.max(250, Math.min(20_000, timeoutMs)) : 6_000 };
      }
      if (!needsApproval(current, work)) await execute(current, work);
      else askApproval(current, work, { op, label: control.label, site: work.page.url ?? current.url, destination: control.destination, text });
      return;
    }
    if (op === 'network_read' || op === 'network_stop') {
      const network = tab.network;
      if (!network) throw new Error('Start network capture for this tab first.');
      if (op === 'network_stop') stopCapture(network);
      const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(100, args.limit)) : 30;
      finish(current, work, {
        tabId: tab.tabId,
        capturing: network.capturing,
        dropped: network.dropped,
        retained: network.entries.length,
        requests: network.entries.slice(-limit),
      });
      return;
    }
    if (!['tab_focus', 'tab_reload', 'tab_close', 'network_start'].includes(op)) {
      throw new Error('That browser operation is unavailable.');
    }
    if (tab === current && op === 'tab_close') throw new Error('Only agent-created tabs can be closed.');
    if (tab === current && op === 'tab_reload' && !canNavigate(current)) {
      throw new Error('Reloading the original tab is unavailable while the user reviews each action.');
    }
    if (!needsApproval(current, work)) await execute(current, work);
    else askApproval(current, work, { op, label: tab === current ? current.url : `Tab ${tab.tabId} · ${tab.origin}` });
  } catch (error) {
    finish(current, work, undefined, error.message);
  }
}

function scheduleExpiry(current) {
  clearTimeout(current.expiry);
  current.expiry = setTimeout(() => endSession(current, 'Sharing expired.'), current.expiresAt - Date.now());
}

function extendSharing(current) {
  if (!current || Date.now() >= current.expiresAt) throw new Error('Sharing has already ended.');
  current.expiresAt = Math.min(current.expiresAt + SHARE_TIME, Date.now() + MAX_SHARE_TIME);
  scheduleExpiry(current);
  for (const tab of [current, ...current.tabs.values()]) {
    void tab.page?.request('extend', { expiresAt: current.expiresAt }).catch(() => {});
  }
}

async function startSharing(tabId) {
  if (session) throw new Error('Stop the current session before sharing another tab.');
  notice = '';
  const tab = await browser.tabs.get(tabId);
  if (tab.incognito || !tab.url || !/^https?:\/\//i.test(tab.url) || tab.status === 'loading') {
    throw new Error('Select a regular web page that has finished loading.');
  }
  if (session) throw new Error('A tab is already being shared.');

  const current = {
    tabId,
    windowId: tab.windowId,
    url: tab.url,
    origin: new URL(tab.url).origin,
    tabs: new Map(),
    reads: new Map(),
    queue: [],
    expiresAt: Date.now() + SHARE_TIME,
  };
  session = current;
  scheduleExpiry(current);
  updateBadge();

  try {
    await browser.scripting.executeScript({ target: { tabId }, files: ['page.js'] });
    if (session !== current) return;
    const page = openPage(tabId);
    trackPage(current, current, page, current.url);
    const handshake = await page.request('begin', { url: current.url, expiresAt: current.expiresAt });
    page.documentId = handshake?.documentId;
    if (session !== current) return;

    current.host = browser.runtime.connectNative(HOST);
    current.startup = setTimeout(() => endSession(current, 'The local companion did not start. Check its setup.'), 5_000);
    current.host.onDisconnect.addListener(() => {
      const message = current.ready ? 'The local companion disconnected.' : 'Zen could not start the local companion. Run “node bridge/setup.mjs install”, then try again.';
      endSession(current, message);
    });
    current.host.onMessage.addListener(message => {
      if (session !== current) return;
      if (message.kind === 'ready') {
        clearTimeout(current.startup);
        current.ready = true;
      } else if (message.kind === 'request') {
        void handleRequest(current, message);
      } else if (message.kind === 'closed' && current.client?.id === message.clientId) {
        endSession(current, 'The approved client disconnected.');
      } else if (message.kind === 'cancel' || message.kind === 'closed') {
        const index = current.queue.findIndex(work => work.id === message.id && work.clientId === message.clientId);
        if (index !== -1) {
          const [queued] = current.queue.splice(index, 1);
          clearTimeout(queued.timeout);
          respond(current, queued, undefined, 'The client canceled the request.');
          updateBadge();
          drainQueue(current);
          return;
        }
        const work = current.work?.id === message.id || message.kind === 'closed' ? current.work : current.reads.get(message.id);
        if (work?.clientId === message.clientId) finish(current, work, undefined, 'The client canceled the request.');
      }
    });
  } catch (error) {
    endSession(current, error.message);
    throw error;
  }
}

async function decide(id, clientId, decision) {
  const current = session;
  const work = current?.work;
  if (!work?.approval || work.id !== id || work.clientId !== clientId) {
    throw new Error('This request is no longer available.');
  }
  if (Date.now() >= current.expiresAt) {
    endSession(current, 'Sharing expired.');
    return;
  }
  if (Date.now() >= work.deadline) {
    finish(current, work, undefined, 'Approval in Zen expired.');
    return;
  }
  if (decision !== 'approve' && (!['session', 'ask_on_click'].includes(decision) || work.op !== 'connect')) {
    work.denied = true;
    finish(current, work, undefined, 'The user denied the request in Zen.');
    return;
  }

  clearTimeout(work.timeout);
  const { label } = work.approval;
  work.approval = undefined;
  if (work.entry) work.entry.state = 'running';
  closeApprovalWindow();
  updateBadge();

  try {
    if (work.op === 'connect') {
      await current.page.request('verify');
      if (!isWorking(current, work)) return;
      const permission = decision === 'approve' ? 'per_action' : decision;
      current.client = { id: clientId, label, permission, origins: new Set([current.origin]) };
      announceActivity(current, 'connect');
      finish(current, work, { status: 'connected', url: current.url, tabId: current.tabId, permission, expiresAt: current.expiresAt });
    } else {
      await execute(current, work);
    }
  } catch (error) {
    finish(current, work, undefined, error.message);
  }
}

async function getStatus() {
  if (session && Date.now() >= session.expiresAt) endSession(session, 'Sharing expired.');
  const current = session;
  if (!current) return { state: 'off', notice };
  const tabs = await describeTabs(current);
  if (session !== current) return getStatus();
  const { client, work, expiresAt, ready } = current;
  const approval = work?.approval && { ...work.approval, id: work.id, clientId: work.clientId, deadline: work.deadline };
  return {
    state: client ? 'connected' : ready ? 'waiting' : 'starting',
    tabs: tabs.map(tab => ({
      ...tab,
      history: (tab.sharedByUser ? current : current.tabs.get(tab.tabId))?.history ?? [],
    })),
    expiresAt,
    canExtend: expiresAt - Date.now() < MAX_SHARE_TIME - SHARE_TIME,
    client: client?.label,
    permission: client?.permission,
    lastRequestAt: current.lastRequestAt,
    approval,
  };
}

browser.tabs.onUpdated.addListener((tabId, change, info) => {
  const current = session;
  if (!current) return;
  const tab = tabId === current.tabId ? current : current.tabs.get(tabId);
  if (!tab) return;
  if (change.status === 'loading' && !tab.loading) {
    tab.loading = true;
    tab.loadingDocument = tab.page?.documentId ?? tab.loadingDocument;
  } else if (change.status === 'complete') {
    tab.loading = false;
    tab.reloadPending = false;
    tab.loadingDocument = undefined;
  }
  if (change.status === 'loading' || change.url) tab.navigation = (tab.navigation ?? 0) + 1;
  if (change.status || change.url) tab.changedAt = Date.now();
  const clickPage = current.work?.clickPending && current.work.tab === tab ? current.work.page : undefined;
  if (current.tabId === tabId) {
    if (canNavigate(current) && change.status === 'complete' && info && !info.url) {
      endSession(current, 'Sharing stopped because the tab left the shared origin.');
      return;
    }
    if (change.status !== 'loading' && (!change.url || change.url === current.url)) {
      if (change.status === 'complete' && !current.page) void restoreActivity(current, current);
      return;
    }
    if (!canNavigate(current)) {
      endSession(current, 'Sharing stopped because the page changed.');
      return;
    }
    if (change.url) {
      const url = new URL(change.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== current.origin) {
        endSession(current, `Sharing stopped because the tab left ${current.origin}.`);
        return;
      }
      current.url = change.url;
    }
    closePage(current, clickPage);
    if (change.status !== 'loading') void restoreActivity(current, current);
  } else {
    if (change.status === 'loading' || (change.url && change.url !== (tab.page?.url ?? tab.opening?.url))) closePage(tab, clickPage);
    if (!tab.page && change.status !== 'loading') void restoreActivity(current, tab);
  }
});
browser.tabs.onRemoved.addListener(tabId => {
  if (session?.tabId === tabId) endSession(session, 'Sharing stopped because the shared tab was closed.');
  const tab = session?.tabs.get(tabId);
  if (tab) {
    tab.page?.disconnect();
    session.tabs.delete(tabId);
  }
});

browser.action.onClicked.addListener(() => browser.sidebarAction.toggle());
browser.runtime.onConnect.addListener(port => {
  if (port.name !== 'sidebar' || !isPanel(port.sender?.url)) return;
  sidebars.add(port);
  port.onDisconnect.addListener(() => sidebars.delete(port));
});

browser.runtime.onMessage.addListener((message, sender) => {
  if (!isPanel(sender.url)) return false;
  switch (message?.op) {
    case 'status': return getStatus();
    case 'share': return startSharing(message.tabId);
    case 'extend': return Promise.resolve().then(() => extendSharing(session));
    case 'release': return Promise.resolve().then(() => releaseClient(session));
    case 'stop': endSession(session, 'Sharing stopped.'); return Promise.resolve();
    case 'decide': return decide(message.id, message.clientId, message.decision);
    default: return false;
  }
});
