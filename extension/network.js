const NETWORK_FILTER = { urls: ['http://*/*', 'https://*/*'] };
const NETWORK_LIMIT = 150;

function stopCapture(network) {
  network.capturing = false;
  for (const entry of network.requests.values()) entry.state = 'incomplete';
  network.requests.clear();
}

function captureFor({ tabId, frameId }) {
  if (!session?.client || Date.now() >= session.expiresAt || frameId !== 0) return;
  const tab = tabId === session.tabId ? session : session.tabs.get(tabId);
  if (tab?.network?.capturing) return tab;
}

function requestStarted(details) {
  const tab = captureFor(details);
  if (!tab) return;
  const { network } = tab;
  const origin = tab.origin ?? new URL(tab.url).origin;
  const url = new URL(details.url);
  if (details.type === 'main_frame') {
    if (url.origin !== origin) {
      stopCapture(network);
      return;
    }
  } else {
    const source = details.documentUrl || details.originUrl;
    if (!source || new URL(source).origin !== origin) return;
  }

  const entry = {
    requestId: details.requestId,
    url: (url.origin + url.pathname).slice(0, 512),
    method: details.method,
    type: details.type,
    startedAt: details.timeStamp,
    state: 'pending',
  };
  if (network.entries.length === NETWORK_LIMIT) {
    const oldest = network.entries.shift();
    if (network.requests.get(oldest.requestId) === oldest) network.requests.delete(oldest.requestId);
    network.dropped += 1;
  }
  network.entries.push(entry);
  network.requests.set(details.requestId, entry);
}

function requestEnded(details, state) {
  const network = captureFor(details)?.network;
  const entry = network?.requests.get(details.requestId);
  if (!entry) return;
  network.requests.delete(details.requestId);
  entry.state = state;
  entry.durationMs = Math.max(0, Math.round(details.timeStamp - entry.startedAt));
  if (details.statusCode !== undefined) entry.status = details.statusCode;
  if (details.fromCache !== undefined) entry.fromCache = details.fromCache;
  if (details.error) entry.error = details.error.slice(0, 200);
}

browser.webRequest.onBeforeRequest.addListener(requestStarted, NETWORK_FILTER);
browser.webRequest.onBeforeRedirect.addListener(details => requestEnded(details, 'redirected'), NETWORK_FILTER);
browser.webRequest.onCompleted.addListener(details => requestEnded(details, 'completed'), NETWORK_FILTER);
browser.webRequest.onErrorOccurred.addListener(details => requestEnded(details, 'failed'), NETWORK_FILTER);
