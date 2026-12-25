# Zen Agent Bridge — live browser test report

Handoff for Codex. Tested against real Zen Browser + the Node stdio MCP server, not just the vm unit suite.

- Date: 2026-12-25
- MCP registration: `/home/async/opencode.json` → `node /home/async/code/zen-agent-bridge/bridge/mcp.mjs OpenCode`
- Node: 26.13.1 (mise)
- Site used: `https://chunkhound.ai/` (Astro docs, client-side nav filter, light/dark toggle, GitHub API XHR, Umami analytics script)
- Client: OpenCode Code Mode calling all `zen-agent-bridge` tools
- Approval mode: `session` (all tools approved for the sharing session)
- Unit suite: `node --test test/sharing.test.mjs` → 4/4 pass (490 ms), including the new same-origin navigation + capture test

## Tool matrix (all 13 tools)

| Tool | Status | What was exercised | Result |
| --- | --- | --- | --- |
| `zen_connect` | PASS | 3 attempts before a tab was shared, then connected | `{"status":"connected","url":"https://chunkhound.ai/","tabId":48,"permission":"session","expiresAt":...}` |
| `zen_snapshot` | PASS | Home, Getting Started, Architecture, FAQ, Configuration, CLI Reference | URL, title, visible text, and control list with clickable/typeable flags |
| `zen_click` | PASS | Top-nav Getting Started, Architecture, FAQ; sidebar Configuration; light/dark toggle | Same-origin navigation and DOM state toggle both worked |
| `zen_type` | PASS | `Filter pages` search input (2 different tabs), `Architecture` and `FAQ` queries | Live sidebar filtering confirmed in subsequent snapshot |
| `zen_tab_list` | PASS | Before/after `zen_tab_create`, after `zen_tab_close` | Correct `sharedByUser`, `accessible`, `active`, `status`, `url`, `title` |
| `zen_tab_create` | PASS | `https://chunkhound.ai/docs/configuration/`, `https://chunkhound.ai/docs/cli-reference/` | Returns new `tabId`; scoped to requested origin |
| `zen_tab_focus` | PASS | Switch from agent tab back to tab 48 | `{"tabId":48,"status":"focused"}` |
| `zen_tab_reload` | PASS | Reload agent-created tab 54 after starting capture | `{"tabId":54,"status":"reloading"}`, capture observed 17 requests |
| `zen_tab_close` | PASS | Close tab 52, then tab 54 | `{"status":"closed"}`, gone from `zen_tab_list` |
| `zen_network_start` | PASS | Original tab (before same-origin nav) and agent-created tab (before reload) | `{"tabId":...,"capturing":true}` |
| `zen_network_read` | PASS | `limit: 5/10/12/20` on both tabs | Status, timing, `fromCache`, `error` (`NS_ERROR_ABORT` for `cloud.umami.is/script.js`), `dropped: 0` |
| `zen_network_stop` | PASS | Both tabs | `capturing: false`, buffer still readable, `retained` 17/20/40 |
| `zen_disconnect` | NOT RUN | Deliberately skipped to keep the live sharing session open for further testing | — |

## Pass-by-pass notes

### Pass 1 (before the 16:40:35 extension/server edit)

- `zen_network_start` + `zen_click` on Getting Started succeeded; the following `zen_snapshot` returned `Zen closed the sharing session.`
- Reconnect required a fresh **Share this tab** in Zen; `zen_network_read` then errored `Start network capture for this tab first.` — capture buffer does not survive a session reset.
- After re-sharing, the other tools worked normally.

### Pass 2 (after 16:40:35 edit; `background.js` and `bridge/mcp.mjs` changed)

- Same-origin navigation with `session` approval stayed stable: FAQ → Configuration → multiple reloads/navs without dropping the session.
- `zen_network_start` on the original tab followed by `zen_click` to a new path captured 20 requests for the resulting page load, including `api.github.com/repos/chunkhound/chunkhound` (200, cached) and `cloud.umami.is/script.js` (failed, `NS_ERROR_ABORT`).
- Documented agent-tab flow (`zen_tab_create` → `zen_network_start` → `zen_tab_reload` → `zen_network_read`) works: 17 requests captured on tab 54.
- Light mode toggle persisted across navigations; control label correctly flipped to `Switch to dark mode`.

## Findings / rough edges (reproducible)

1. **Load race right after `zen_tab_create`** — `zen_network_start` on tab 54 immediately after `zen_tab_create` failed with `This tab is outside its shared web origin or is still opening.` A later call succeeded once status was `complete`. `background.js:129-135` `inspectTab` rejects when the new background tab has no `http(s)` URL yet. The README workflow tells agents to start capture on the returned tab; without a wait primitive this is a race.
2. **Load race after `zen_click` / `zen_tab_reload`** — `zen_snapshot` returns `This tab is still loading. Try again when it finishes.` (`background.js:141`). In Code Mode there is no sleep/timer, so retrying in a tight loop does not help; the agent has to end its turn and call again. Happened twice during navigation and once after reload.
3. **Control IDs are invalidated by any DOM change** — after a `zen_click` or `zen_type`, a stale `target` gives `This control changed. Read a fresh snapshot before requesting another action.` Forcing a full `zen_snapshot` before every action doubles round-trips on interactive pages.
4. **Capture buffer is per-session** — a reconnect or session expiry wipes it, so debugging a failed connect is awkward.
5. **No way to test `zen_disconnect` without ending the session** — fine functionally, but there is no automated full-lifecycle browser smoke test covering it.

None of these are correctness bugs in the security model; all are agent-ergonomics issues.

## Agent experience

What works well:

- The approval model is the strongest part. `Approve for session` makes multi-step browsing practical without a prompt per click, while origin scoping and 15-minute expiry are clear boundaries. Errors are human-readable and actionable (`Use zen_connect to request access...`, `Start network capture for this tab first.`, `Only agent-created tabs can be closed.`).
- Tool names and schemas are predictable; `tabId` defaulting to the shared tab keeps the common path short. The single in-flight request guard (`background.js:235-238`) prevents interleaved actions.
- Network metadata is genuinely useful for debugging page loads — status, duration, cache flag, and failures — without dumping headers/bodies.
- No TCP/HTTP listener, native messaging over a private Unix socket: low-friction local setup that works immediately once the add-on is loaded.

Where it slowed me down:

- The handshake cost 3 `zen_connect` attempts before a tab was shared. That is expected UX for manual sharing, but the error `In Zen, open Zen Agent Bridge and select Share this tab first.` gives no signal about whether a request is pending vs. no tab selected. Showing status (no tab shared / waiting for approval / denied) in the tool response would remove guesswork.
- Every navigation or DOM mutation forced an extra round-trip (wait for load, fresh snapshot, then act). On a 6-page tour that was ~2x the tool calls a human would make.
- `zen_snapshot` emits the entire visible text plus a large control list; on the homepage that is several thousand tokens for one call. There is no way to ask for a bounded region, a search term, or just the interactive controls.
- Visual state is invisible: I could infer light mode from a button label, but not verify layout, overlays, or broken rendering.
- The 15-minute timer and session drop on extension reload mean long integration runs need reconnect handling baked into the agent's flow.

## Tools I need more (priority order)

1. **`zen_wait` / `zen_ready` (or `waitForLoad` on `zen_snapshot`, `zen_click`, `zen_tab_reload`, `zen_tab_create`)** — highest value. Eliminates findings 1 and 2. Accept a condition like `complete`, `urlContains`, or `selector`; return as soon as the tab is ready instead of making the agent guess.
2. **Stable control handles or a targeted `zen_find`** — findings 3. Either keep IDs stable for the same DOM node across snapshots (keyed by element identity), or allow `zen_click`/`zen_type` to accept a label/selector with an ambiguity error. Alternative low-cost fix: return a `snapshotId` + per-control generation so stale targets give a precise "snapshot from 2 actions ago" message rather than forcing a full re-snapshot.
3. **`zen_press` / `zen_key` and `zen_select`** — Enter to submit forms, Escape to close dialogs, Tab navigation, and `<select>` options. `page.js` currently handles ordinary click and text input only; the README already acknowledges some controls need physical keystrokes.
4. **`zen_screenshot`** — scoped to the same origin/privacy rules, returns a compact image of the tab. Needed for layout verification and for identifying controls that snapshots omit.
5. **`zen_navigate` (same-origin only)** — go directly to a known path on the shared origin without hunting for a link. Keep cross-origin blocked by design.
6. **`zen_snapshot` filtering / pagination** — e.g. `{ include: "controls" | "text" | "both", query, maxChars }` to avoid dumping full page text when only a control is needed.
7. **Network capture filtering + `zen_network_wait`** — filter by URL substring/status/type and await a matching request after a form submit. Do **not** add query strings, headers, or bodies; the current privacy boundary is right. Ideally persist the capture buffer across reconnects within the same tab lifetime, or at least document clearly that it does not.
8. **Richer `zen_connect` status** — distinguish "no tab shared", "approval pending in Zen", and "denied" in the error text.

Explicitly **not** needed: arbitrary JS evaluation (`zen_eval`) or cross-origin tab hopping. Both would undermine the permission model that makes this bridge safe to approve.

## Suggested next steps for Codex

- Add a `wait`-capable helper in `background.js` (`pageFor` / `inspectTab` + `zen_snapshot` option) to close the two load races, then add vm unit tests for the waiting path in `test/sharing.test.mjs`.
- Consider control-handle stability in `extension/page.js` (currently IDs are generated per snapshot with a 12-hex prefix).
- Add `zen_press` and `zen_select` behind the existing `prepare` → approval → `execute` pipeline so per-action review keeps working unchanged.
- Extend `test/sharing.test.mjs` with a full lifecycle case including `disconnect` and capture-buffer semantics, and keep a manual browser smoke test checklist based on the matrix above.
