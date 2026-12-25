const elements = Object.fromEntries([...document.querySelectorAll('[id]')].map(element => [element.id, element]));
let approval;
let busy = false;
let updating = false;

function display(value) {
  return String(value || '').replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '�');
}

function update(state) {
  const sharing = state.state !== 'off';
  const minutes = Math.max(0, Math.ceil((state.expiresAt - Date.now()) / 60_000));
  const timeLeft = `${minutes} min left`;
  const access = { session: 'All tools approved', ask_on_click: 'Asks before button clicks', per_action: 'Reviews each action' }[state.permission];
  const idleMinutes = Math.floor((Date.now() - state.lastRequestAt) / 60_000);
  const idle = idleMinutes > 0 ? ` · idle ${idleMinutes} min` : '';
  const labels = {
    off: ['Tab sharing is off', state.notice || 'Share this tab when you’re ready to connect a local agent.'],
    starting: ['Starting local companion', 'Zen is opening the connection.'],
    waiting: ['Ready to connect', `Ask your agent to run zen_connect. ${timeLeft}.`],
    connected: ['Sharing is active', `${display(state.client)} · ${access}${idle} · ${timeLeft}`],
  };

  [elements.headline.textContent, elements.detail.textContent] = labels[state.state];
  elements.state.dataset.mode = state.state;
  elements.share.hidden = sharing;
  elements.stop.hidden = !sharing;
  elements.release.hidden = state.state !== 'connected';
  elements.site.hidden = !sharing;
  elements.site.textContent = display(state.url);
  approval = state.approval;
  elements.approval.hidden = !approval;
  if (!approval) return;

  const requestTitles = {
    connect: 'Allow this client to connect?',
    click: 'Approve this click?',
    pointer_click: 'Approve this pointer click?',
    type: 'Approve this text entry?',
    select_text: 'Approve this text selection?',
    scroll: 'Approve this scroll?',
    tab_create: 'Open this tab?',
    tab_focus: 'Focus this tab?',
    tab_reload: 'Reload this tab?',
    tab_close: 'Close this tab?',
    network_start: 'Start network capture?',
  };
  const connecting = approval.op === 'connect';
  elements.allow.textContent = connecting ? 'Review each action' : 'Approve';
  elements['allow-session'].hidden = !connecting;
  elements['allow-ask'].hidden = !connecting;
  elements['session-scope'].hidden = !connecting;
  elements.request.textContent = requestTitles[approval.op];
  elements.target.textContent = display(approval.label);
  elements['request-site'].hidden = !approval.site;
  elements['request-site'].textContent = display(approval.site);
  elements.destination.hidden = !approval.destination;
  elements.destination.textContent = display(approval.destination);
  const showsText = approval.op === 'type' || approval.op === 'select_text';
  elements.input.hidden = !showsText;
  elements.input.textContent = showsText
    ? display(approval.text === undefined ? 'Select all text' : JSON.stringify(approval.text)) : '';
}

async function refresh() {
  if (updating || busy) return;
  updating = true;
  try {
    const state = await browser.runtime.sendMessage({ op: 'status' });
    if (!busy) update(state);
  } catch {
    showError('Zen Agent Bridge is unavailable. Reopen the popup to try again.');
  } finally {
    updating = false;
  }
}

function showError(message) {
  elements.error.textContent = message;
  elements.error.hidden = !message;
}

async function run(action) {
  if (busy) return;
  busy = true;
  showError('');
  const buttons = [elements.share, elements.stop, elements.allow, elements.deny, elements['allow-session'], elements['allow-ask'], elements.release];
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

function decide(decision) {
  if (!approval) return;
  const { id, clientId } = approval;
  return run(() => browser.runtime.sendMessage({ op: 'decide', id, clientId, decision }));
}

elements.share.addEventListener('click', () => run(async () => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('Select a web page in Zen first.');
  await browser.runtime.sendMessage({ op: 'share', tabId: tab.id });
}));
elements.stop.addEventListener('click', () => run(() => browser.runtime.sendMessage({ op: 'stop' })));
elements.deny.addEventListener('click', () => decide('deny'));
elements.allow.addEventListener('click', () => decide('approve'));
elements['allow-ask'].addEventListener('click', () => decide('ask_on_click'));
elements.release.addEventListener('click', () => run(() => browser.runtime.sendMessage({ op: 'release' })));
elements['allow-session'].addEventListener('click', () => decide('session'));
void refresh();
setInterval(refresh, 650);
