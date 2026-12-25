# Zen Agent Bridge

Share an open Zen tab with an MCP client running on the same Linux account. The client can inspect pages, interact with controls, open tabs, and debug HTTP requests. In Zen you can review actions individually or approve all tools once for the current sharing session.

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
3. Select **Approve for session** to let that client use all tools until sharing ends. Select **Review each action** to let it read the page and approve actions individually as they come up.
4. Select **Stop sharing** at any point. Sharing also ends when the original tab closes, when the approved client disconnects, or when the 15-minute timer expires. With **Approve for session**, the original tab can navigate and reload within the same origin. Leaving that origin ends sharing. With **Review each action**, changing the original tab’s URL or reloading it ends sharing. Tabs opened by the agent stay open when sharing ends.

For a first try, ask your agent to use `zen_connect` to connect to the tab and `zen_snapshot` to tell you which controls are on the page.

| Tool | What it does |
| --- | --- |
| `zen_connect` | Requests your approval to connect to the tab you selected. |
| `zen_snapshot` | Waits briefly for the page to settle and reads its title, URL, text, controls, or both. |
| `zen_wait` | Waits for a shared tab to finish loading, optionally checking for a URL substring or expected visible text. |
| `zen_click` | Clicks a control from the latest snapshot. |
| `zen_pointer_click` | Hit-tests a control from the latest snapshot and sends synthetic pointer and mouse events at its visible coordinates. |
| `zen_type` | Replaces the contents of a text input, textarea, or contenteditable editor with plain text. |
| `zen_select_text` | Selects existing text in a control marked `selectText`. Omit `text` to select the whole editor. |
| `zen_scroll` | Scrolls the page up or down by a signed number of CSS pixels. |
| `zen_tab_list` | Lists the original tab and tabs created during the current session. |
| `zen_tab_create` | Opens an HTTP or HTTPS URL and returns the new tab ID. Tabs open in the background by default. |
| `zen_tab_focus` | Brings a shared tab to the foreground. |
| `zen_tab_reload` | Reloads a tab on its shared origin. Reloading the original tab requires session approval. |
| `zen_tab_close` | Closes an agent-created tab. |
| `zen_network_start` | Starts a fresh network capture for a tab. |
| `zen_network_read` | Reads recent requests while capture is running or after it stops. |
| `zen_network_stop` | Stops capture and returns recent requests. |
| `zen_disconnect` | Ends the sharing session. |

Pass `tabId` to target an agent-created tab. Page and network tools default to the original tab. Snapshots discover controls inside page components, including nested shadow roots. They prioritize typeable controls within the 100-control limit and set `controlsTruncated` when the scan or list reaches its limit. Take a new snapshot after each click or text entry. The add-on uses the page’s ordinary click and input events. Some controls require a physical click or keystroke and may need you to act directly in Zen.

Use `zen_snapshot({ include: "text", maxChars: 4000 })` to read a page without returning or refreshing its control IDs. Use `include: "controls"` when you only need the controls. Tab listing, network reads, waits, and snapshots on different tabs can run in parallel. Actions run one at a time. A snapshot that creates control IDs and an action that uses them on the same tab should run in order.

To format existing editor text, call `zen_select_text` with the editor's control ID, then call `zen_click` on the formatting button, such as **Bold**. Both IDs can come from the same snapshot. If the toolbar appears only after selecting text, take a new snapshot while the selection is active.

After opening or navigating a tab, a snapshot can wait up to eight seconds for the page to settle. If a site updates its content after load, use `zen_wait` with `urlContains` or `textContains` (or both). If navigation interrupts a click reply, the tool can return `status: "navigated"` with `clickConfirmed: false`. Inspect the resulting page before retrying the click.

Shared pages show a labeled agent cursor from connection until sharing ends. It keeps the last tool label between calls, updates when a new call comes in, and moves directly to the target when the agent clicks or types. The toolbar badge shows `…` during a tool call and `!` when it needs a decision.

To debug page loading, start capture before navigating within the same origin or reloading. You can do this on the original tab with session approval, or use `zen_tab_create` and start capture on the returned tab ID. The capture reports top-frame HTTP request methods, paths, status codes, durations, and failures. It keeps up to 150 entries in memory. Query strings, fragments, request headers, and bodies are omitted. Paths may contain private information.

## Access scope

One client can access the original page and up to eight tabs it creates during the session. For each agent-created tab, page inspection and network capture are scoped to the origin requested when opening it. Private tabs, restricted browser pages, embedded frames, password controls, and file controls are outside the supported scope. The extension uses Zen’s HTTP and HTTPS website access permissions for injection into agent-created tabs and for network capture. The snapshot omits live form values and editable text. Visible content and the page URL can still contain private information. A cloud-backed agent may send tool results to its model provider.

The bridge uses Firefox Native Messaging, a private Unix socket, and MCP over stdio. It opens no TCP or HTTP listener. It trusts your local OS account. Approve requests only from clients you started and recognize.

## Remove

Stop sharing and remove the temporary add-on through `about:debugging`. Remove the MCP entry from your client. From the original extracted folder, run `node bridge/setup.mjs uninstall` to remove the native companion registration.
