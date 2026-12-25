# Zen Agent Bridge

Share an open Zen tab with an MCP client running on the same Linux account. The client can inspect pages, interact with controls, open tabs, and debug HTTP requests. In Zen you can review every action, be asked only before button clicks, or approve everything for the current sharing session.

## Set up

You need Zen Browser for Linux, Node.js 20 or later, npm, and an MCP client that can launch a **stdio** server. Keep the extracted folder in a stable location because the configuration uses absolute paths.

From the extracted `zen-agent-bridge` folder, run:

```sh
npm ci --ignore-scripts
node bridge/setup.mjs install
```

The setup script registers the companion in the Firefox-compatible native messaging directory under your account. It prints the exact MCP command and arguments for that installation. Add them to your client and restart or reload its MCP configuration. The last argument is the client name shown when Zen asks you to approve the connection. Set a different name for each client you configure.

In Zen, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `extension/manifest.json`. Open **Zen Agent Bridge** from Zen’s extensions menu. You can pin it to the toolbar to keep the sharing badge visible. Reload the add-on after restarting Zen. A persistent Firefox release installation uses a signed add-on.

## Share a page

1. Open the tab you want to share. In the extension, select **Share this tab**.
2. Ask your agent to run `zen_connect`. Open the extension when its badge shows `!` and check the client name.
3. Choose how much the client can do until sharing ends:
   - **Review each action**: it can read the page, and you approve each action as it comes up.
   - **Ask before button clicks**: it can also type, scroll, open tabs, follow links and capture network requests. You approve every other click, such as **Post**, **Send** or **Delete**. A link is judged by its HTML, so a site can still attach an action to one.
   - **Approve everything for session**: it can use all tools without asking.
4. Select **Disconnect client** to free the tab for a different client while it stays shared. The next client needs its own approval and gets no access to tabs the first one opened. The popup shows how long the current client has been idle.
5. Select **Stop sharing** at any point. Sharing also ends when the original tab closes, when the approved client disconnects, or when the 15-minute timer expires. Unless you review each action, the original tab can navigate and reload within the same origin. Leaving that origin ends sharing. With **Review each action**, changing the original tab’s URL or reloading it ends sharing. Tabs opened by the agent stay open when sharing ends.

For a first try, ask your agent to use `zen_connect` to connect to the tab and `zen_snapshot` to tell you which controls are on the page.

| Tool | What it does |
| --- | --- |
| `zen_connect` | Requests your approval to connect to the tab you selected. |
| `zen_snapshot` | Waits briefly for the page to settle and reads its title, URL, viewport text, controls, or both. |
| `zen_wait` | Waits for a shared tab to finish loading, optionally checking for a URL substring, expected visible text, or an enabled control. |
| `zen_click` | Clicks a control from the latest snapshot. |
| `zen_pointer_click` | Hit-tests a control from the latest snapshot and sends synthetic pointer and mouse events at its visible coordinates. |
| `zen_type` | Replaces the contents of a text input, textarea, or contenteditable editor with plain text, and reports whether the field then held that text. |
| `zen_select_text` | Selects existing text in a control marked `selectText`. Omit `text` to select the whole editor. |
| `zen_scroll` | Scrolls by a signed number of CSS pixels and reports actual movement, position, and boundaries. Pass a control's `target` to scroll its nearest scrollable container. |
| `zen_tab_list` | Lists the original tab and tabs created during the current session. |
| `zen_tab_create` | Opens an HTTP or HTTPS URL and returns the new tab ID. Tabs open in the background by default. |
| `zen_tab_focus` | Brings a shared tab to the foreground. |
| `zen_tab_reload` | Reloads a tab on its shared origin. The original tab can't be reloaded while you review each action. |
| `zen_tab_close` | Closes an agent-created tab. |
| `zen_network_start` | Starts a fresh network capture for a tab. |
| `zen_network_read` | Reads recent requests while capture is running or after it stops. |
| `zen_network_stop` | Stops capture and returns recent requests. |
| `zen_disconnect` | Ends the sharing session. |

Pass `tabId` to target an agent-created tab. Page and network tools default to the original tab. Snapshots discover controls inside page components, including nested shadow roots. They read the current viewport by default and include viewport scroll offset and size. Scroll and take another snapshot to see more, or use `scope: "page"` for a bounded scan that includes off-screen content. Controls can be clicked unless `click` is `false`. `type` and `selectText` appear only when `true`, and `state` (`pressed`, `expanded`, `checked`) only when present. Within the 100-control limit, typeable fields come first, other controls next, and alerts and status messages (`[role="status"]`, `[role="alert"]`) last. The result sets `controlsTruncated` when the scan (80,000 visited nodes for viewport, 20,000 for page, or 2,500 examined controls) or list reaches its limit. Clicks and text entry consume the ID they use. Other IDs from the same snapshot stay usable while their controls remain unchanged. Some controls require a physical click or keystroke and may need you to act directly in Zen.

Use `zen_snapshot({ include: "text", maxChars: 4000 })` to read the viewport without returning or refreshing its control IDs. Use `include: "controls"` when you only need the controls.

To keep snapshots of busy pages small, pass `match` with up to eight strings to return only controls whose label contains one of them, ignoring case. For example, `zen_snapshot({ include: "controls", match: ["title", "body", "post"] })` returns the controls for a post form in one call. List everything you need, because each snapshot with controls replaces the earlier IDs. Pass `mainOnly: true` to leave out navigation, sidebars, and page headers and footers from both text and controls. It relies on the page's HTML landmarks, so it does less on sites without them, and it keeps open dialogs. Both filters apply before the 100-control limit, and `controlsFilteredOut` reports how many scanned controls they removed.

Independent reads (tab listing, network reads, waits, text-only snapshots, and control snapshots on different tabs) can run in parallel, up to 8 at once. Actions run one at a time in order, and conflicting requests wait in a bounded FIFO queue (up to 16 pending, 25-second timeout).

To format existing editor text, call `zen_select_text` with the editor's control ID, then call `zen_click` on the formatting button, such as **Bold**. Both IDs can come from the same snapshot. If the toolbar appears only after selecting text, take a new snapshot while the selection is active.

After opening or navigating a tab, a snapshot can wait up to eight seconds for the page to settle. If a site updates its content after load, use `zen_wait` with `urlContains`, `textContains` or `controlContains`, or a combination. `controlContains` matches the label of an enabled control, which helps with buttons that appear or unlock late. If navigation interrupts a click reply, the tool can return `status: "navigated"` with `clickConfirmed: false`. Inspect the resulting page before retrying the click.

`zen_type` checks the field shortly after typing. `matchesText` is `true` when the field holds your text, ignoring whitespace differences. When it is `false`, `text` has what the field actually holds, up to 2,000 characters. It is `null` if the field was replaced or could not be checked.

A click normally acknowledges event dispatch. For confirmation, pass `expect: { pressed: true }` to wait for an ARIA toggle state, or `expect: { textContains: "Comment posted" }` to wait for visible text in the resulting viewport (`zen_wait` searches page text instead). Both click tools report `acknowledgement` (`event_dispatched` or `navigation_observed`), `verification` (`not_requested`, `matched`, `timeout`, or `unavailable`), and `effectVerified`. Set `timeoutMs` up to 20,000 (default 6,000) for slower feedback.

Shared pages show a labeled agent cursor from connection until sharing ends. It keeps the last tool label between calls, updates when a new call comes in, and moves directly to the target when the agent clicks or types. The toolbar badge shows `…` while a tool call is running or queued and `!` when it needs a decision.

After `zen_scroll`, take a snapshot with `scope: "viewport"` to get controls in the new view. A viewport control ID can only be used while its control remains in view. A scroll result with `atBottom: true` marks the end of the currently loaded content. An infinite feed can still load more and increase `maxScrollY`.

To debug page loading, start capture before navigating within the same origin or reloading. You can do this on the original tab unless you review each action, or use `zen_tab_create` and start capture on the returned tab ID. The capture reports top-frame HTTP request methods, paths, status codes, durations, and failures. It keeps up to 150 entries in memory. Query strings, fragments, request headers, and bodies are omitted. Paths may contain private information.

## Access scope

If another client already holds the shared tab, `zen_connect` names that client and says when it was approved and last used. When sharing ends, the next tool call says why. One client can access the original page and up to eight tabs it creates during the session. For each agent-created tab, page inspection and network capture are scoped to the origin requested when opening it. Private tabs, restricted browser pages, embedded frames, password controls, and file controls are outside the supported scope. The extension uses Zen’s HTTP and HTTPS website access permissions for injection into agent-created tabs and for network capture. The snapshot omits live form values and editable text. Visible content and the page URL can still contain private information. A cloud-backed agent may send tool results to its model provider.

The bridge uses Firefox Native Messaging, a private Unix socket, and MCP over stdio. It opens no TCP or HTTP listener. It trusts your local OS account. Approve requests only from clients you started and recognize.

## Remove

Stop sharing and remove the temporary add-on through `about:debugging`. Remove the MCP entry from your client. From the original extracted folder, run `node bridge/setup.mjs uninstall` to remove the native companion registration.
