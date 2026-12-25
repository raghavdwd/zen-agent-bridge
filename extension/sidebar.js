const elements = Object.fromEntries([...document.querySelectorAll('[id]')].map(element => [element.id, element]));
const rows = new Map();
let approval;
let activeTab;
let busy = false;
let updating = false;

const accessLabels = {
  session: 'Never asks you',
  ask_on_click: 'Asks before clicking buttons and opening new sites',
  per_action: 'Asks every time',
};
const requestTitles = {
  click: 'Allow this click?',
  pointer_click: 'Allow this click?',
  type: 'Allow this text?',
  select_text: 'Allow selecting this text?',
  scroll: 'Allow this scroll?',
  tab_create: 'Open this page in a new tab?',
  tab_focus: 'Switch to this tab?',
  tab_reload: 'Reload this tab?',
  tab_close: 'Close this tab?',
  network_start: 'Record this tab’s network requests?',
};
const activityLabels = {
  snapshot: 'Reading the page',
  wait: 'Waiting for the page',
  click: 'Clicking',
  pointer_click: 'Clicking',
  type: 'Typing in',
  select_text: 'Selecting text in',
  scroll: 'Scrolling',
  tab_create: 'Opening the tab',
  tab_focus: 'Switching to the tab',
  tab_reload: 'Reloading the tab',
  tab_close: 'Closing the tab',
  network_start: 'Starting network recording',
  network_read: 'Reading network requests',
  network_stop: 'Stopping network recording',
};
const stateLabels = { asking: 'needs your approval', failed: 'failed', denied: 'denied' };

function display(value) {
  return String(value || '').replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '�');
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function setOptional(element, text) {
  element.hidden = !text;
  setText(element, display(text));
}

function describeActivity({ op, label, state }) {
  const target = op === 'scroll' ? ` ${label ?? ''}` : label ? ` “${display(label)}”` : '';
  const outcome = stateLabels[state] ? ` · ${stateLabels[state]}` : '';
  return `${activityLabels[op] ?? op}${target}${outcome}`;
}

function clock(time) {
  return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function createRow(tabId) {
  const item = document.createElement('li');
  const title = document.createElement('button');
  title.type = 'button';
  title.className = 'tab-title';
  title.title = 'Go to this tab';
  title.addEventListener('click', () => run(async () => {
    const { windowId } = await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(windowId, { focused: true });
  }));
  const site = document.createElement('p');
  site.className = 'site';
  const now = document.createElement('p');
  now.className = 'now';
  const recent = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Earlier';
  const list = document.createElement('ol');
  recent.append(summary, list);
  item.append(title, site, now, recent);
  return { item, title, site, now, recent, list };
}

function updateRow(row, tab) {
  const [latest, ...earlier] = tab.history;
  const host = tab.url ? new URL(tab.url).host : '';
  setText(row.title, display(tab.title || host) || 'Page is no longer available to the agent');
  setText(row.site, [host, tab.sharedByUser ? 'shared by you' : 'opened by the agent'].filter(Boolean).join(' · '));
  row.item.dataset.state = latest?.state ?? 'idle';
  const finished = latest && !['running', 'asking'].includes(latest.state);
  setText(row.now, latest ? (finished ? 'Last: ' : '') + describeActivity(latest) : 'Nothing yet');
  row.recent.hidden = !earlier.length;
  const key = JSON.stringify(earlier);
  if (row.key === key) return;
  row.key = key;
  row.list.replaceChildren(...earlier.map(entry => {
    const line = document.createElement('li');
    const time = document.createElement('time');
    time.textContent = clock(entry.at);
    line.append(time, describeActivity(entry));
    return line;
  }));
}

function updateTabs(tabs) {
  const open = new Set(tabs.map(tab => tab.tabId));
  for (const [tabId, row] of rows) {
    if (open.has(tabId)) continue;
    row.item.remove();
    rows.delete(tabId);
  }
  for (const tab of tabs) {
    if (!rows.has(tab.tabId)) {
      const row = createRow(tab.tabId);
      rows.set(tab.tabId, row);
      elements.tabs.append(row.item);
    }
    updateRow(rows.get(tab.tabId), tab);
  }
}

function updateApproval(next) {
  const isNew = next && next.id !== approval?.id;
  approval = next;
  elements.approval.hidden = !approval;
  if (!approval) return;
  const connecting = approval.op === 'connect';
  setText(elements.request, connecting ? `Let ${display(approval.label)} use this tab?` : requestTitles[approval.op]);
  setOptional(elements.target, connecting ? '' : approval.label);
  setOptional(elements['request-site'], approval.site && `On ${approval.site}`);
  setOptional(elements.destination, approval.destination && `Goes to ${approval.destination}`);
  const showsText = approval.op === 'type' || approval.op === 'select_text';
  elements.input.hidden = !showsText;
  setText(elements.input, !showsText ? '' : approval.text === undefined ? 'All text' : display(JSON.stringify(approval.text)));
  elements.access.hidden = !connecting;
  if (isNew) document.querySelector('[name="access"][value="ask_on_click"]').checked = true;
  setText(elements.countdown, `Denied automatically in ${Math.max(0, Math.ceil((approval.deadline - Date.now()) / 1_000))} s`);
}

function update(state, tab) {
  const sharing = state.state !== 'off';
  const minutes = Math.max(0, Math.ceil((state.expiresAt - Date.now()) / 60_000));
  const idleMinutes = Math.floor((Date.now() - state.lastRequestAt) / 60_000);
  const idle = idleMinutes > 0 ? ` · idle for ${idleMinutes} min` : '';
  const [headline, detail] = {
    off: ['No agent has access', state.notice],
    starting: ['Starting…', ''],
    waiting: ['Waiting for your agent', 'Tell it: “connect to my Zen tab”.'],
    connected: [`${display(state.client)} is connected`, accessLabels[state.permission] + idle],
  }[state.state];
  setText(elements.headline, headline);
  setOptional(elements.detail, detail);
  elements.state.dataset.mode = state.state;
  updateApproval(state.approval);
  elements.state.hidden = approval?.op === 'connect';

  elements.start.hidden = sharing;
  elements.session.hidden = !sharing;
  if (sharing) {
    setText(elements['time-left'], `${minutes} min left`);
    elements.extend.hidden = !state.canExtend;
    elements.release.hidden = state.state !== 'connected';
    updateTabs(state.tabs);
    return;
  }
  updateTabs([]);
  activeTab = tab;
  const shareable = /^https?:\/\//i.test(tab?.url ?? '') && !tab.incognito;
  setText(elements['page-title'], shareable ? display(tab.title) : 'This page can’t be shared');
  setText(elements['page-site'], shareable ? new URL(tab.url).host : 'Open a regular website first. Private tabs don’t work.');
  if (!busy) elements.share.disabled = !shareable || tab.status === 'loading';
}

async function refresh() {
  if (updating || busy) return;
  updating = true;
  try {
    const [state, [tab]] = await Promise.all([
      browser.runtime.sendMessage({ op: 'status' }),
      browser.tabs.query({ active: true, currentWindow: true }),
    ]);
    if (!busy) update(state, tab);
  } catch {
    showError('Zen Agent Bridge stopped responding. Reload the add-on.');
  } finally {
    updating = false;
  }
}

function showError(message) {
  setOptional(elements.error, message);
}

async function run(action) {
  if (busy) return;
  busy = true;
  showError('');
  const buttons = [...document.querySelectorAll('button')];
  buttons.forEach(button => { button.disabled = true; });
  try {
    await action();
  } catch (error) {
    showError(error.message);
  } finally {
    busy = false;
    buttons.forEach(button => { button.disabled = false; });
    await refresh();
  }
}

function send(op, args) {
  return run(() => browser.runtime.sendMessage({ op, ...args }));
}

function decide(decision) {
  if (approval) return send('decide', { id: approval.id, clientId: approval.clientId, decision });
}

elements.share.addEventListener('click', () => send('share', { tabId: activeTab.id }));
elements.stop.addEventListener('click', () => send('stop'));
elements.release.addEventListener('click', () => send('release'));
elements.extend.addEventListener('click', () => send('extend'));
elements.deny.addEventListener('click', () => decide('deny'));
elements.allow.addEventListener('click', () => decide(
  approval?.op === 'connect' ? document.querySelector('[name="access"]:checked').value : 'approve'));

// background.js opens an approval window only while no sidebar is connected
if (!location.search) browser.runtime.connect({ name: 'sidebar' });
void refresh();
setInterval(refresh, 650);
