(() => {
  if (globalThis.zenAgentBridgeLoaded) return;
  globalThis.zenAgentBridgeLoaded = true;

  const richTextSelector = '[contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]';
  const controlsSelector = `a[href], button, input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], ${richTextSelector}`;
  const editableSelector = `input, textarea, select, ${richTextSelector}`;
  const textTypes = new Set(['text', 'search', 'email', 'url', 'tel']);
  const selectionTypes = new Set(['text', 'search', 'url', 'tel']);
  const activityLabels = {
    connect: 'Connected',
    snapshot: 'Reading page',
    wait: 'Waiting for page',
    click: 'Clicking',
    pointer_click: 'Clicking',
    type: 'Typing',
    select_text: 'Selecting text',
    scroll: 'Scrolling',
    tab_list: 'Listing tabs',
    tab_create: 'Opening tab',
    tab_focus: 'Focusing tab',
    tab_reload: 'Reloading tab',
    tab_close: 'Closing tab',
    network_start: 'Starting network capture',
    network_read: 'Reading network capture',
    network_stop: 'Stopping network capture',
  };

  function createActivity() {
    let host;
    let cursor;
    let label;
    let currentAction;
    let position = { x: 24, y: 26 };

    function mount() {
      host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      const root = host.attachShadow({ mode: 'closed' });
      const style = new CSSStyleSheet();
      style.replaceSync(`
        :host {
          all: initial !important;
          position: fixed !important;
          inset: 0 !important;
          z-index: 2147483647 !important;
          pointer-events: none !important;
        }
        * { pointer-events: none }
        .cursor {
          position: absolute;
          top: 0;
          left: 0;
        }
        .arrow {
          display: block;
          width: 19px;
          height: 23px;
          filter: drop-shadow(0 1px 2px #0008);
        }
        .arrow::before, .arrow::after {
          content: '';
          position: absolute;
          inset: 0;
          background: #fff;
          clip-path: polygon(0 0, 100% 54%, 59% 61%, 40% 100%);
        }
        .arrow::after { inset: 2px 3px 4px 2px; background: #18745e }
        .label {
          position: absolute;
          top: 20px;
          left: 14px;
          padding: 4px 7px;
          border: 1px solid #fff4;
          border-radius: 5px;
          background: #154d41;
          color: #fff;
          font: 600 12px/1.25 system-ui, sans-serif;
          white-space: nowrap;
          box-shadow: 0 2px 6px #0004;
        }
        .cursor[data-left] .label { left: auto; right: 4px }
        .cursor[data-up] .label { top: auto; bottom: 10px }
      `);
      root.adoptedStyleSheets = [style];
      cursor = document.createElement('div');
      cursor.className = 'cursor';
      const arrow = document.createElement('span');
      arrow.className = 'arrow';
      label = document.createElement('span');
      label.className = 'label';
      cursor.append(arrow, label);
      root.append(cursor);
      document.documentElement.append(host);
    }

    function show(action, point) {
      if (!Object.hasOwn(activityLabels, action)) return;
      currentAction = action;
      if (!host?.isConnected) mount();
      if (point) position = point;
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const x = Math.round(Math.max(0, Math.min(width - 18, position.x)));
      const y = Math.round(Math.max(0, Math.min(height - 22, position.y)));
      label.textContent = `Agent · ${activityLabels[action]}`;
      cursor.toggleAttribute('data-left', x + 14 + label.offsetWidth > width && x > label.offsetWidth + 4);
      cursor.toggleAttribute('data-up', y > height - 51);
      cursor.style.transform = `translate(${x}px, ${y}px)`;
    }

    return {
      show,
      move(action, point) {
        show(currentAction ?? action, point);
      },
      close() {
        host?.remove();
      },
    };
  }

  function center(element) {
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(document.documentElement.clientWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(document.documentElement.clientHeight, rect.bottom);
    if (right > left && bottom > top) return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }

  function clean(value, limit) {
    return (value || '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim().slice(0, limit);
  }

  function visible(element) {
    return Boolean(element?.isConnected && element.getClientRects().length &&
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  }

  function composedParent(element) {
    return element.assignedSlot ?? element.parentElement ?? element.getRootNode().host;
  }

  function closestAcrossRoots(element, selector) {
    for (let node = element; node; node = composedParent(node)) {
      if (node.matches(selector)) return node;
    }
    return null;
  }

  function shadowRoot(element) {
    // Firefox can expose browser-owned roots on built-in elements.
    return element.shadowRoot ?? (element.localName.includes('-') ? element.openOrClosedShadowRoot : null);
  }

  function* pageElements() {
    const walkers = [document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT)];
    while (walkers.length) {
      const element = walkers.at(-1).nextNode();
      if (!element) {
        walkers.pop();
        continue;
      }
      yield element;
      const root = shadowRoot(element);
      if (root) walkers.push(document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT));
    }
  }

  function hitAt(x, y) {
    let hit = document.elementFromPoint(x, y);
    while (hit) {
      const root = shadowRoot(hit);
      const inner = root?.elementFromPoint(x, y);
      if (!inner || inner === hit || inner.getRootNode() !== root) break;
      hit = inner;
    }
    return hit;
  }

  function pointerTarget(element, x, y) {
    const hit = hitAt(x, y);
    if (!hit || closestAcrossRoots(hit, '[inert], [aria-disabled="true"], :disabled')) return null;
    return closestAcrossRoots(hit, controlsSelector) === element ? hit : null;
  }

  function pointerClick(element, validate, show) {
    element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
    validate();
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    const rects = element.getClientRects();
    for (let index = 0; index < Math.min(rects.length, 24); index += 1) {
      const rect = rects[index];
      const left = Math.max(0, rect.left);
      const right = Math.min(width, rect.right);
      const top = Math.max(0, rect.top);
      const bottom = Math.min(height, rect.bottom);
      if (right <= left || bottom <= top) continue;
      const clientX = (left + right) / 2;
      const clientY = (top + bottom) / 2;
      const hit = pointerTarget(element, clientX, clientY);
      if (!hit) continue;
      show('pointer_click', { x: clientX, y: clientY });

      const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX, clientY, button: 0 };
      function pointer(name, buttons, detail = 0) {
        return hit.dispatchEvent(new PointerEvent(name, {
          ...init, buttons, detail, pointerId: 1, pointerType: 'mouse', isPrimary: true,
        }));
      }
      function mouse(name, buttons) {
        return hit.dispatchEvent(new MouseEvent(name, { ...init, buttons, detail: 1 }));
      }
      function confirmHit() {
        validate();
        if (pointerTarget(element, clientX, clientY) !== hit) {
          throw new Error('The pointer target changed during the click. Read a fresh snapshot.');
        }
      }

      const compatibilityEvents = pointer('pointerdown', 1);
      confirmHit();
      if (compatibilityEvents && mouse('mousedown', 1)) element.focus({ preventScroll: true });
      confirmHit();
      pointer('pointerup', 0);
      confirmHit();
      if (compatibilityEvents) mouse('mouseup', 0);
      confirmHit();
      pointer('click', 0, 1);
      return { status: 'clicked', method: 'pointer', trusted: false };
    }
    throw new Error('The control has no unobstructed click point in the viewport.');
  }

  function plainText(root, limit, budget, visibleOnly = true) {
    if (!root) return '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts = [];
    let length = 0;
    let visited = 0;
    for (let node = walker.nextNode(); node && length < limit && visited < budget; node = walker.nextNode()) {
      visited += 1;
      const value = clean(node.textContent, limit - length);
      const parent = node.parentElement;
      if (!value || !parent || closestAcrossRoots(parent, `${editableSelector}, script, style, template, noscript`) ||
          (visibleOnly && !visible(parent))) continue;
      parts.push(value);
      length += value.length + 1;
    }
    return parts.join(' ');
  }

  function describe(element) {
    if (!(element instanceof HTMLElement) || !visible(element) || element.matches(':disabled') ||
        closestAcrossRoots(element, '[inert], [aria-disabled="true"]') || element.matches('input[type="password"], input[type="file"]')) {
      return null;
    }

    const labelledBy = (element.getAttribute('aria-labelledby') || '').split(/\s+/)
      .map(id => element.getRootNode().getElementById(id))
      .map(node => plainText(node, 180, 100, false)).join(' ');
    const labels = Array.from(element.labels || [], node => plainText(node, 180, 100)).join(' ');
    const ownText = plainText(element, 180, 100);
    const label = clean(labelledBy || element.getAttribute('aria-label') || labels || ownText ||
      element.title || element.getAttribute('placeholder') || element.getAttribute('name') ||
      (element instanceof HTMLInputElement && element.type) || element.localName, 180);

    const isInput = element instanceof HTMLInputElement;
    const richText = element.isContentEditable && element.matches(richTextSelector);
    const type = !element.readOnly && (richText || element instanceof HTMLTextAreaElement || (isInput && textTypes.has(element.type)));
    const canSelect = type && (!isInput || selectionTypes.has(element.type));
    const submit = (element instanceof HTMLButtonElement && element.type === 'submit') ||
      (isInput && ['submit', 'image'].includes(element.type));
    const destination = element instanceof HTMLAnchorElement ? element.href :
      submit && element.form ? (element.getAttribute('formaction') ? element.formAction : element.form.action) : undefined;
    const click = !destination || /^https?:\/\//i.test(destination);

    return {
      label,
      click,
      type,
      selectText: canSelect,
      destination,
      kind: richText ? 'contenteditable' :
        isInput || element instanceof HTMLButtonElement ? `${element.localName}:${element.type}` : element.localName,
    };
  }

  function editorSelection(element) {
    element.focus({ preventScroll: true });
    const root = element.getRootNode();
    if (root.activeElement !== element || !element.isContentEditable ||
        closestAcrossRoots(element, '[inert], [aria-disabled="true"]')) {
      throw new Error('The text editor no longer accepts input.');
    }
    return root.getSelection?.() ?? document.getSelection();
  }

  function setText(element, text, kind) {
    if (kind === 'contenteditable') {
      const selection = editorSelection(element);
      selection.setBaseAndExtent(element, 0, element, element.childNodes.length);
      if (selection.anchorNode !== element || selection.focusNode !== element ||
          !document.execCommand(text ? 'insertText' : 'delete', false, text)) {
        throw new Error('Zen could not replace the editor text.');
      }
      return { status: 'filled' };
    }
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set;
    setter.call(element, text);
    element.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }));
    return { status: 'filled' };
  }

  function uniqueTextOffset(value, text) {
    const start = value.indexOf(text);
    if (start === -1) throw new Error('The requested text was not found in this editor.');
    if (value.indexOf(text, start + 1) !== -1) throw new Error('The requested text occurs more than once. Include surrounding text to identify the selection.');
    return start;
  }

  function selectText(element, text, kind) {
    if (kind !== 'contenteditable') {
      element.focus({ preventScroll: true });
      if (element.getRootNode().activeElement !== element || !describe(element)?.selectText) {
        throw new Error('The text field no longer accepts a selection.');
      }
      const start = text === undefined ? 0 : uniqueTextOffset(element.value, text);
      const end = text === undefined ? element.value.length : start + text.length;
      element.setSelectionRange(start, end);
      return { status: 'selected' };
    }

    const selection = editorSelection(element);
    if (text === undefined) {
      selection.setBaseAndExtent(element, 0, element, element.childNodes.length);
      return { status: 'selected' };
    }

    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const spans = [];
    let value = '';
    let visited = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (++visited > 5_000 || value.length + node.length > 100_000) {
        throw new Error('This editor is too large to match text. Select the whole editor or narrow it in Zen.');
      }
      const parent = node.parentElement;
      if (!parent?.isContentEditable || !visible(parent) ||
          closestAcrossRoots(parent, '[inert], [aria-disabled="true"], script, style, template, noscript')) {
        value += '\0';
        continue;
      }
      const start = value.length;
      value += node.data;
      spans.push({ node, start, end: value.length });
    }
    const start = uniqueTextOffset(value, text);
    const end = start + text.length;
    const first = spans.find(span => span.start <= start && start < span.end);
    const last = spans.find(span => span.start < end && end <= span.end);
    selection.setBaseAndExtent(first.node, start - first.start, last.node, end - last.start);
    return { status: 'selected' };
  }

  browser.runtime.onConnect.addListener(port => {
    if (port.name !== 'zen-agent-page') return;

    let url;
    let expiresAt;
    let timer;
    let snapshot = new Map();
    const activity = createActivity();

    function close() {
      clearInterval(timer);
      window.removeEventListener('pagehide', close);
      window.removeEventListener('hashchange', checkUrl);
      window.removeEventListener('popstate', checkUrl);
      snapshot.clear();
      activity.close();
      port.disconnect();
    }

    function checkUrl() {
      if (location.href !== url || Date.now() >= expiresAt) close();
    }

    function lookup({ target, type }) {
      const entry = snapshot.get(target);
      const details = entry && describe(entry.element);
      const capability = type === 'pointer_click' ? 'click' : type === 'select_text' ? 'selectText' : type;
      if (!details || !details[capability] || JSON.stringify(entry.details) !== JSON.stringify(details)) {
        throw new Error('This control changed. Read a fresh snapshot before requesting another action.');
      }
      return entry;
    }

    function handle(op, args) {
      if (op === 'begin' && !url) {
        if (location.href !== args.url || window.top !== window || !/^https?:$/.test(location.protocol)) {
          throw new Error('The tab changed before sharing could start.');
        }
        url = args.url;
        expiresAt = args.expiresAt;
        window.addEventListener('pagehide', close, { once: true });
        window.addEventListener('hashchange', checkUrl);
        window.addEventListener('popstate', checkUrl);
        timer = setInterval(checkUrl, 800);
        return true;
      }
      if (location.href !== url || Date.now() >= expiresAt) throw new Error('This page is no longer shared.');

      if (op === 'verify') return true;
      if (op === 'ready') {
        return document.readyState === 'complete' &&
          (!args.textContains || plainText(document.body, 14_000, 8_000).toLowerCase().includes(args.textContains.toLowerCase()));
      }
      if (op === 'activity') {
        activity.show(args.op);
        return true;
      }
      if (op === 'snapshot') {
        activity.move('snapshot');
        const result = { title: clean(document.title, 300), url };
        if (args?.include !== 'controls') {
          result.text = plainText(document.body, args?.maxChars ?? 14_000, 8_000).slice(0, args?.maxChars ?? 14_000);
        }
        if (args?.include === 'text') return result;
        snapshot = new Map();
        const fields = [];
        const others = [];
        let visited = 0;
        let examined = 0;
        let truncated = false;
        for (const element of pageElements()) {
          if (++visited > 20_000 || examined >= 2_500) {
            truncated = true;
            break;
          }
          if (!element.matches(controlsSelector)) continue;
          examined += 1;
          const details = describe(element);
          if (!details || (!details.click && !details.type) || details.destination?.length > 2_048) continue;
          const group = details.type ? fields : others;
          if (group.length < 100) group.push({ element, details });
          else truncated = true;
        }
        const prefix = [...crypto.getRandomValues(new Uint8Array(6))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        const controls = [...fields, ...others.slice(0, 100 - fields.length)].map((entry, index) => {
          const id = `${prefix}-${index + 1}`;
          const { label, kind, click, type, selectText } = entry.details;
          snapshot.set(id, entry);
          return { id, label, kind, click, type, selectText };
        });
        return {
          ...result,
          controls,
          controlsTruncated: truncated || fields.length + others.length > 100,
        };
      }
      if (op === 'prepare') return lookup(args).details;
      if (op === 'preview') {
        if (args.type === 'scroll') activity.move('scroll');
        else {
          const { element } = lookup(args);
          if (!center(element)) element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
          activity.move(args.type, center(element));
        }
        return true;
      }
      if (op === 'execute') {
        if (args.type === 'scroll') {
          const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
          window.scrollBy({ top: args.deltaY, behavior });
          activity.move('scroll');
          return { status: 'scrolling', deltaY: args.deltaY };
        }
        const { element, details } = lookup(args);
        if (JSON.stringify(args.control) !== JSON.stringify(details)) throw new Error('This control no longer matches the approval.');
        if (args.type === 'select_text') {
          activity.move('select_text', center(element));
          return selectText(element, args.text, details.kind);
        }
        snapshot.clear();
        if (args.type === 'type') {
          activity.move('type', center(element));
          return setText(element, args.text, details.kind);
        }
        if (args.type === 'pointer_click') {
          return pointerClick(element, () => {
            if (location.href !== url || Date.now() >= expiresAt || JSON.stringify(describe(element)) !== JSON.stringify(details)) {
              throw new Error('The control changed during the click. Read a fresh snapshot.');
            }
          }, activity.move);
        }
        activity.move('click', center(element));
        element.click();
        return { status: 'clicked' };
      }
      throw new Error('Unknown page operation.');
    }

    port.onDisconnect.addListener(close);
    port.onMessage.addListener(({ id, op, args }) => {
      let response;
      try {
        response = { id, result: handle(op, args) };
      } catch (error) {
        response = { id, error: error.message };
      }
      try {
        port.postMessage(response);
      } catch {
        close();
      }
    });
  });
})();
