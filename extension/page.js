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
      hide() {
        host?.remove();
        currentAction = undefined;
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

  function viewportFilter() {
    const clipping = new WeakMap();
    return element => {
      const rect = element.getBoundingClientRect();
      let left = Math.max(0, rect.left);
      let right = Math.min(document.documentElement.clientWidth, rect.right);
      let top = Math.max(0, rect.top);
      let bottom = Math.min(document.documentElement.clientHeight, rect.bottom);
      for (let parent = composedParent(element);
        right > left && bottom > top && parent && parent !== document.documentElement;
        parent = composedParent(parent)) {
        if (parent === document.scrollingElement) continue;
        let clip = clipping.get(parent);
        if (clip === undefined) {
          const { overflowX, overflowY } = getComputedStyle(parent);
          const x = overflowX !== 'visible';
          const y = overflowY !== 'visible';
          clip = null;
          if ((x || y) && parent.getClientRects().length) {
            const box = parent.getBoundingClientRect();
            clip = {
              x, y, left: box.left + parent.clientLeft, top: box.top + parent.clientTop,
              width: parent.clientWidth, height: parent.clientHeight,
            };
          }
          clipping.set(parent, clip);
        }
        if (clip?.x) {
          left = Math.max(left, clip.left);
          right = Math.min(right, clip.left + clip.width);
        }
        if (clip?.y) {
          top = Math.max(top, clip.top);
          bottom = Math.min(bottom, clip.top + clip.height);
        }
      }
      return right > left && bottom > top;
    };
  }

  function scrollPosition(scroller) {
    const scrollY = scroller.scrollTop;
    const maxScrollY = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    return { scrollY, maxScrollY, atTop: scrollY <= 1, atBottom: scrollY >= maxScrollY - 1 };
  }

  function scrollPage(deltaY, element) {
    const page = document.scrollingElement ?? document.documentElement;
    let scroller = page;
    for (let ancestor = element; ancestor && ancestor !== page; ancestor = composedParent(ancestor)) {
      if (ancestor.scrollHeight > ancestor.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(ancestor).overflowY)) {
        scroller = ancestor;
        break;
      }
    }
    const before = scrollPosition(scroller);
    if (scroller === page) window.scrollBy({ top: deltaY, behavior: 'instant' });
    else scroller.scrollBy({ top: deltaY, behavior: 'instant' });
    const after = scrollPosition(scroller);
    const movedBy = after.scrollY - before.scrollY;
    const atBoundary = deltaY > 0 ? after.atBottom : after.atTop;
    return {
      status: movedBy ? 'scrolled' : atBoundary ? 'boundary' : 'unchanged',
      container: scroller === page ? 'page' : 'element',
      deltaY,
      startY: before.scrollY,
      movedBy,
      ...after,
    };
  }

  function closestAcrossRoots(element, selector) {
    for (let node = element; node; node = composedParent(node)) {
      if (node.matches(selector)) return node;
    }
    return null;
  }

  function mainFilter() {
    const hasMain = [...document.querySelectorAll('main, [role="main"]')].some(visible);
    return element => {
      let sideContent = false;
      let pageHeader = false;
      let inMain = false;
      for (let node = element; node; node = composedParent(node)) {
        if (node.matches('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return true;
        if (node.matches('nav, aside, [role="navigation"], [role="complementary"], [role="banner"], [role="contentinfo"], [role="search"]')) sideContent = true;
        if (node.matches('header, footer')) pageHeader = true;
        // a header or footer inside an article or section belongs to that content
        if (node.matches('main, [role="main"], article, section')) pageHeader = false;
        if (node.matches('main, [role="main"]')) inMain = true;
      }
      return !sideContent && !pageHeader && (inMain || !hasMain);
    };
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

  function plainText(root, limit, budget, visibleOnly = true, include, contextOnly = false) {
    if (!root) return '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const parts = [];
    let length = 0;
    let visited = 0;
    for (let node = walker.nextNode(); node && length < limit && visited < budget; node = walker.nextNode()) {
      visited += 1;
      const parent = node.parentElement;
      if (!parent || (include && !include(parent)) ||
          closestAcrossRoots(parent, `${editableSelector}, script, style, template, noscript`) ||
          (contextOnly && closestAcrossRoots(parent, `${controlsSelector}, [role="status"], [role="alert"]`)) ||
          (visibleOnly && !visible(parent))) continue;
      const value = clean(node.textContent, limit - length);
      if (!value) continue;
      parts.push(value);
      length += value.length + 1;
    }
    return parts.join(' ');
  }

  function opensLink(element) {
    if (!(element instanceof HTMLAnchorElement) || element.getAttribute('role') === 'button') return false;
    return element.href.split('#')[0] !== location.href.split('#')[0];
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
    const state = {};
    for (const name of ['pressed', 'expanded', 'checked']) {
      const value = element.getAttribute(`aria-${name}`);
      if (value === 'true' || value === 'false' || value === 'mixed') state[name] = value === 'mixed' ? value : value === 'true';
    }
    if (isInput && ['checkbox', 'radio'].includes(element.type)) state.checked = element.checked;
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
      state,
      destination,
      opensOnly: element.localName === 'summary' || opensLink(element),
      kind: richText ? 'contenteditable' :
        isInput || element instanceof HTMLButtonElement ? `${element.localName}:${element.type}` : element.localName,
    };
  }

  function controlContext(element) {
    const container = closestAcrossRoots(composedParent(element),
      'article, [role="article"], [role="listitem"], li, form, [data-urn], [data-post-id]') ?? composedParent(element);
    if (!container) return {};
    return {
      container,
      key: JSON.stringify([container.id, container.getAttribute('data-urn'), container.getAttribute('data-post-id')]),
      text: plainText(container, 320, 120, true, undefined, true),
    };
  }

  function sameContext(element, expected) {
    const { container, key, text } = controlContext(element);
    return container === expected.container && key === expected.key && text === expected.text;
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

  function typedState({ element, text }) {
    const value = element.isContentEditable ? element.innerText : element.value;
    const normalize = string => string.replace(/[\u200B\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    const matchesText = normalize(value) === normalize(text);
    return { matchesText, length: value.length, ...(!matchesText && { text: value.slice(0, 2_000) }) };
  }

  function hasControl(label, viewport) {
    const inViewport = viewport ? viewportFilter() : undefined;
    let visited = 0;
    let examined = 0;
    for (const element of pageElements()) {
      if (++visited > (viewport ? 80_000 : 20_000) || examined >= 2_500) return false;
      if (!element.matches(controlsSelector) || (inViewport && !inViewport(element))) continue;
      examined += 1;
      const details = describe(element);
      if ((details?.click || details?.type) && details.label.toLowerCase().includes(label)) return true;
    }
    return false;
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
    let lastClick;
    let lastTyped;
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
      if (!details || (type !== 'scroll' && !details[capability]) || JSON.stringify(entry.details) !== JSON.stringify(details)) {
        throw new Error('This control changed. Read a fresh snapshot before requesting another action.');
      }
      if (entry.viewport && !viewportFilter()(entry.element)) {
        throw new Error('This control is outside the current viewport. Take a new viewport snapshot.');
      }
      if (!sameContext(entry.element, entry.context)) {
        throw new Error('The content around this control changed. Read a fresh snapshot before requesting another action.');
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
        return { documentId: performance.timeOrigin };
      }
      if (location.href !== url || Date.now() >= expiresAt) throw new Error('This page is no longer shared.');

      if (op === 'verify') return true;
      if (op === 'extend') {
        expiresAt = args.expiresAt;
        return true;
      }
      if (op === 'scroll_ready') return Boolean(document.body && document.readyState !== 'loading');
      if (op === 'ready') {
        return document.readyState === 'complete' &&
          (!args.textContains || plainText(document.body, 14_000, args.viewport ? 80_000 : 8_000, true,
            args.viewport ? viewportFilter() : undefined)
            .toLowerCase().includes(args.textContains.toLowerCase())) &&
          (!args.controlContains || hasControl(clean(args.controlContains, 100).toLowerCase(), args.viewport));
      }
      if (op === 'typed_state') {
        return lastTyped?.target === args.target && lastTyped.element.isConnected ? typedState(lastTyped) : null;
      }
      if (op === 'idle') {
        activity.hide();
        return true;
      }
      if (op === 'click_state') {
        if (!lastClick || lastClick.target !== args.target || !lastClick.element.isConnected ||
            !sameContext(lastClick.element, lastClick.context)) return null;
        return describe(lastClick.element)?.state.pressed ?? null;
      }
      if (op === 'activity') {
        activity.show(args.op);
        return true;
      }
      if (op === 'snapshot') {
        activity.move('snapshot');
        const viewport = args?.scope !== 'page';
        const inViewport = viewport ? viewportFilter() : undefined;
        const inMain = args?.mainOnly ? mainFilter() : undefined;
        const match = args?.match?.map(value => clean(value, 100).toLowerCase());
        const result = {
          title: clean(document.title, 300),
          url,
          scope: viewport ? 'viewport' : 'page',
          viewport: {
            scrollX: window.scrollX,
            ...scrollPosition(document.scrollingElement ?? document.documentElement),
            width: document.documentElement.clientWidth,
            height: document.documentElement.clientHeight,
          },
        };
        if (args?.include !== 'controls') {
          result.text = plainText(document.body, args?.maxChars ?? 14_000, viewport ? 80_000 : 8_000, true,
            element => (!inViewport || inViewport(element)) && (!inMain || inMain(element)))
            .slice(0, args?.maxChars ?? 14_000);
        }
        if (args?.include === 'text') return result;
        snapshot = new Map();
        const fields = [];
        const others = [];
        const notices = [];
        let visited = 0;
        let examined = 0;
        let truncated = false;
        let filteredOut = 0;
        for (const element of pageElements()) {
          if (++visited > (viewport ? 80_000 : 20_000) || examined >= 2_500) {
            truncated = true;
            break;
          }
          if (!element.matches(controlsSelector)) continue;
          if (inViewport && !inViewport(element)) continue;
          examined += 1;
          const details = describe(element);
          if (!details || (!details.click && !details.type) || details.destination?.length > 2_048) continue;
          if ((match && !match.some(value => details.label.toLowerCase().includes(value))) || (inMain && !inMain(element))) {
            filteredOut += 1;
            continue;
          }
          const group = details.type ? fields : closestAcrossRoots(element, '[role="status"], [role="alert"]') ? notices : others;
          if (group.length < 100) group.push({ element, details });
          else truncated = true;
        }
        const prefix = [...crypto.getRandomValues(new Uint8Array(6))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        const candidates = [...fields, ...others, ...notices];
        const controls = candidates.slice(0, 100).map((entry, index) => {
          const id = `${prefix}-${index + 1}`;
          const { label, kind, click, type, selectText, state } = entry.details;
          snapshot.set(id, { ...entry, viewport, context: controlContext(entry.element) });
          return {
            id, label, kind,
            ...(!click && { click }),
            ...(type && { type }),
            ...(selectText && { selectText }),
            ...(Object.keys(state).length && { state }),
          };
        });
        return {
          ...result,
          controls,
          controlsTruncated: truncated || candidates.length > 100,
          ...((match || inMain) && { controlsFilteredOut: filteredOut }),
        };
      }
      if (op === 'prepare') return lookup(args).details;
      if (op === 'preview') {
        if (args.type === 'scroll') {
          const element = args.target ? lookup(args).element : undefined;
          activity.move('scroll', element && center(element));
        }
        else {
          const { element } = lookup(args);
          if (!center(element)) element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
          activity.move(args.type, center(element));
        }
        return true;
      }
      if (op === 'execute') {
        if (args.type === 'scroll') {
          const entry = args.target ? lookup(args) : undefined;
          if (entry && JSON.stringify(args.control) !== JSON.stringify(entry.details)) {
            throw new Error('This control no longer matches the approval.');
          }
          return scrollPage(args.deltaY, entry?.element);
        }
        const { element, details, context } = lookup(args);
        if (JSON.stringify(args.control) !== JSON.stringify(details)) throw new Error('This control no longer matches the approval.');
        if (args.type === 'select_text') {
          activity.move('select_text', center(element));
          return selectText(element, args.text, details.kind);
        }
        snapshot.delete(args.target);
        if (args.type === 'type') {
          activity.move('type', center(element));
          lastTyped = { target: args.target, element, text: args.text };
          return setText(element, args.text, details.kind);
        }
        if (args.type === 'pointer_click') {
          const result = pointerClick(element, () => {
            if (location.href !== url || Date.now() >= expiresAt || JSON.stringify(describe(element)) !== JSON.stringify(details)) {
              throw new Error('The control changed during the click. Read a fresh snapshot.');
            }
          }, activity.move);
          lastClick = { target: args.target, element, context };
          return result;
        }
        activity.move('click', center(element));
        element.click();
        lastClick = { target: args.target, element, context };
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
