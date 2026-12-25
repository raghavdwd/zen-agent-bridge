const HOST = 'local.zen_agent_bridge';
const SHARE_TIME = 15 * 60_000;
const APPROVAL_TIME = 42_000;
const MAX_MANAGED_TABS = 8;
const READ_OPS = new Set(['tab_list', 'snapshot', 'wait', 'network_read']);
const READ_LIMIT = 8;
const READY_TIMEOUT = 8_000;
const NAVIGATION_SETTLE = 300;
const POPUP = browser.runtime.getURL('popup.html');
let session;
let notice = '';

function updateBadge() {
  const badge = session?.work?.approval ? '!' : session?.work || session?.reads.size ? '…' : session ? 'ON' : '';
  browser.action.setBadgeText({ text: badge }).catch(() => {});
  browser.action.setBadgeBackgroundColor({ color: badge === '!' ? '#925400' : '#246251' }).catch(() => {});
}

function respond(current, request, result, error) {
  try {
    current.host?.postMessage({ kind: 'response', id: request.id, clientId: request.clientId, result, error });
  } catch {
    endSession(current, 'The local connection closed.');
  }
}

function endSession(current, message) {
  if (!current || session !== current) return;
  session = undefined;
  notice = message;
  clearTimeout(current.expiry);
  clearTimeout(current.startup);
  clearTimeout(current.work?.timeout);
  if (current.work) {
    const work = current.work;
    if (work.clickPending && work.tab.navigation !== work.clickNavigation) {
      respond(current, work, { status: 'navigated', clickConfirmed: false, sharingEnded: true });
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
  current.page?.disconnect();
  for (const tab of current.tabs.values()) tab.page?.disconnect();
  current.tabs.clear();
  current.host?.disconnect();
  updateBadge();
}

function finish(current, work, result, error) {
  if (session !== current || !hasWork(current, work)) return;
  clearTimeout(work.timeout);
  if (work.readOnly) current.reads.delete(work.id);
  else current.work = undefined;
  respond(current, work, result, error);
  updateBadge();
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
  work.deadline = Date.now() + APPROVAL_TIME;
  work.timeout = setTimeout(() => finish(current, work, undefined, 'Approval in Zen expired.'), APPROVAL_TIME);
  updateBadge();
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
    if (tab === current && current.client?.permission !== 'session') {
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
      await page.request('begin', { url: info.url, expiresAt: current.expiresAt });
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

async function pageFor(current, work, tab, info) {
  if (tab === current && current.client.permission !== 'session') {
    if (!current.page) throw new PageTransportError('The shared page closed or navigated.');
    return current.page;
  }
  info ??= await inspectTab(tab);
  if (info.status === 'loading') throw new Error('This tab is still loading. Try again when it finishes.');
  if (!isWorking(current, work)) throw new Error('The request is no longer active.');
  const page = await attachPage(current, tab, info);
  if (!isWorking(current, work)) throw new Error('The request is no longer active.');
  return page;
}

async function readReadyPage(current, work, args) {
  const timeout = work.op === 'wait' && Number.isInteger(args.timeoutMs)
    ? Math.max(250, Math.min(15_000, args.timeoutMs)) : READY_TIMEOUT;
  const deadline = Date.now() + timeout;
  const timeoutError = 'Timed out waiting for the shared page to reach the requested state.';
  work.timeout = setTimeout(() => finish(current, work, undefined, timeoutError), timeout);
  const urlContains = work.op === 'wait' && typeof args.urlContains === 'string' ? args.urlContains.slice(0, 512) : undefined;
  const textContains = work.op === 'wait' && typeof args.textContains === 'string' ? args.textContains.slice(0, 512) : undefined;
  while (isWorking(current, work)) {
    const info = await waitForTab(current, work, deadline, { urlContains });
    const navigation = work.tab.navigation;
    try {
      const page = await pageFor(current, work, work.tab, info);
      const ready = await page.request('ready', { textContains });
      if (ready && isWorking(current, work) && navigation === work.tab.navigation) {
        if (work.op === 'wait') return { tabId: work.tab.tabId, url: info.url, status: 'ready' };
        const result = await page.request('snapshot', {
          include: args.include === 'text' || args.include === 'controls' ? args.include : 'both',
          maxChars: Number.isInteger(args.maxChars) ? Math.max(1, Math.min(14_000, args.maxChars)) : 14_000,
        });
        if (navigation === work.tab.navigation) return { ...result, tabId: work.tab.tabId };
      }
    } catch (error) {
      const pageChanged = error instanceof PageTransportError || [
        'The shared page changed.', 'This page is no longer shared.', 'The tab changed before sharing could start.',
      ].includes(error.message);
      if (!pageChanged && navigation === work.tab.navigation) throw error;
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
  try {
    return await page.request('execute', args);
  } catch (error) {
    if (!(error instanceof PageTransportError)) throw error;
    for (let attempt = 0; attempt < 6 && isWorking(current, work); attempt += 1) {
      if (tab.navigation !== work.clickNavigation) {
        return { status: 'navigated', clickConfirmed: false };
      }
      await pause(100);
    }
    throw new Error('The click result could not be confirmed. Inspect the tab before retrying.');
  } finally {
    work.clickPending = false;
    if (page !== tab.page) page.disconnect();
  }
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
    case 'scroll':
      await page.request('preview', { type: op, target: args.target });
      await pause(160);
      if (isWorking(current, work)) {
        result = op === 'click' || op === 'pointer_click'
          ? await executeClick(current, work) : await page.request('execute', args);
      }
      break;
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
      await browser.tabs.reload(tab.tabId);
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
    const pinnedPage = tab === current && current.client.permission !== 'session';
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

async function handleRequest(current, request) {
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

  const { op } = request;
  const args = request.args || {};
  const readOnly = READ_OPS.has(op);
  const tabId = args.tabId ?? current.tabId;
  const usesControls = (op === 'snapshot' && args.include !== 'text') || ['click', 'pointer_click', 'type', 'select_text'].includes(op);
  const controlConflict = usesControls && (
    current.work?.usesControls && current.work.tabId === tabId ||
    [...current.reads.values()].some(read => read.usesControls && read.tabId === tabId)
  );
  if ((!readOnly && current.work) || (readOnly && current.reads.size >= READ_LIMIT) || controlConflict) {
    respond(current, request, undefined, controlConflict
      ? 'A control snapshot or action on this tab is still in progress.'
      : readOnly ? 'Too many Zen reads are in progress.' : 'Another Zen action is still in progress.');
    return;
  }
  const work = { id: request.id, clientId: request.clientId, op, readOnly, tabId, usesControls };
  if (readOnly) current.reads.set(work.id, work);
  else current.work = work;
  updateBadge();
  if (!pairing) announceActivity(current, op);
  try {
    if (pairing) {
      const label = String(request.args?.label || 'Local MCP client').slice(0, 60);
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
      if (current.client.permission === 'session') await execute(current, work);
      else askApproval(current, work, { op, label: work.args.url });
      return;
    }
    work.tab = sharedTab(current, args.tabId);
    const { tab } = work;
    if (op === 'snapshot' || op === 'wait') {
      finish(current, work, await readReadyPage(current, work, args));
      return;
    }
    if (['click', 'pointer_click', 'type', 'select_text', 'scroll'].includes(op)) {
      if (op === 'scroll' && (!Number.isInteger(args.deltaY) || args.deltaY === 0 || Math.abs(args.deltaY) > 2_000)) {
        throw new Error('Use a signed scroll distance from 1 to 2,000 pixels.');
      }
      work.page = await pageFor(current, work, tab);
      if (!isWorking(current, work)) return;
      if (op === 'scroll') {
        work.args = { deltaY: args.deltaY, type: op };
        if (current.client.permission === 'session') await execute(current, work);
        else {
          const direction = args.deltaY > 0 ? 'down' : 'up';
          askApproval(current, work, {
            op, label: `Scroll ${direction} ${Math.abs(args.deltaY)} pixels`, site: work.page.url ?? current.url,
          });
        }
        return;
      }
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
      if (current.client.permission === 'session') await execute(current, work);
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
    if (tab === current && op === 'tab_reload' && current.client.permission !== 'session') {
      throw new Error('Reloading the original tab requires session approval.');
    }
    if (current.client.permission === 'session') await execute(current, work);
    else askApproval(current, work, { op, label: tab === current ? current.url : `Tab ${tab.tabId} · ${tab.origin}` });
  } catch (error) {
    finish(current, work, undefined, error.message);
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
    expiresAt: Date.now() + SHARE_TIME,
  };
  session = current;
  current.expiry = setTimeout(() => endSession(current, 'Sharing expired.'), SHARE_TIME);
  updateBadge();

  try {
    await browser.scripting.executeScript({ target: { tabId }, files: ['page.js'] });
    if (session !== current) return;
    trackPage(current, current, openPage(tabId), current.url);
    await current.page.request('begin', { url: current.url, expiresAt: current.expiresAt });
    if (session !== current) return;

    current.host = browser.runtime.connectNative(HOST);
    current.startup = setTimeout(() => endSession(current, 'The local companion did not start. Check its setup.'), 5_000);
    current.host.onDisconnect.addListener(() => {
      const message = current.ready ? 'The local companion disconnected.' : 'The local companion is unavailable. Run the setup script.';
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
  if (decision !== 'approve' && (decision !== 'session' || work.op !== 'connect')) {
    finish(current, work, undefined, 'The user denied the request in Zen.');
    return;
  }

  clearTimeout(work.timeout);
  const { label } = work.approval;
  work.approval = undefined;
  updateBadge();

  try {
    if (work.op === 'connect') {
      await current.page.request('verify');
      if (!isWorking(current, work)) return;
      const permission = decision === 'session' ? 'session' : 'per_action';
      current.client = { id: clientId, label, permission };
      announceActivity(current, 'connect');
      finish(current, work, { status: 'connected', url: current.url, tabId: current.tabId, permission, expiresAt: current.expiresAt });
    } else {
      await execute(current, work);
    }
  } catch (error) {
    finish(current, work, undefined, error.message);
  }
}

function getStatus() {
  if (session && Date.now() >= session.expiresAt) endSession(session, 'Sharing expired.');
  if (!session) return { state: 'off', notice };
  const { client, work, url, expiresAt, ready } = session;
  const approval = work?.approval && { ...work.approval, id: work.id, clientId: work.clientId };
  return {
    state: client ? 'connected' : ready ? 'waiting' : 'starting',
    url,
    expiresAt,
    client: client?.label,
    permission: client?.permission,
    approval,
  };
}

browser.tabs.onUpdated.addListener((tabId, change, info) => {
  const current = session;
  if (!current) return;
  const tab = tabId === current.tabId ? current : current.tabs.get(tabId);
  if (!tab) return;
  if (change.status === 'loading' || change.url) tab.navigation = (tab.navigation ?? 0) + 1;
  if (change.status || change.url) tab.changedAt = Date.now();
  const clickPage = current.work?.clickPending && current.work.tab === tab ? current.work.page : undefined;
  if (current.tabId === tabId) {
    if (current.client?.permission === 'session' && change.status === 'complete' && info && !info.url) {
      endSession(current, 'Sharing stopped because the tab left the shared origin.');
      return;
    }
    if (change.status !== 'loading' && (!change.url || change.url === current.url)) {
      if (change.status === 'complete' && !current.page) void restoreActivity(current, current);
      return;
    }
    if (current.client?.permission !== 'session') {
      endSession(current, 'Sharing stopped because the page changed.');
      return;
    }
    if (change.url) {
      const url = new URL(change.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== current.origin) {
        endSession(current, 'Sharing stopped because the tab left the shared origin.');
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
  if (session?.tabId === tabId) endSession(session, 'The shared tab closed.');
  const tab = session?.tabs.get(tabId);
  if (tab) {
    tab.page?.disconnect();
    session.tabs.delete(tabId);
  }
});

browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.url !== POPUP) return false;
  switch (message?.op) {
    case 'status': return Promise.resolve(getStatus());
    case 'share': return startSharing(message.tabId);
    case 'stop': endSession(session, 'Sharing stopped.'); return Promise.resolve();
    case 'decide': return decide(message.id, message.clientId, message.decision);
    default: return false;
  }
});
