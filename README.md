# Rex Canvas

Rex Canvas gives a coding agent a pane it can draw in. Ask how something works and the agent opens a diagram beside your terminal. Ask a follow-up and it changes that diagram, while your selection, zoom, and sliders stay where you left them.

It can also show an HTML mockup. Click part of the page and the agent knows which line of the file you mean.

It needs macOS and Rex. It works with Rex Server 1.0.1 and 1.1.0-preview.2, and uses no preview features.

## Install

You need Go 1.27, Node 24 or later, and the Xcode Command Line Tools.

```sh
make
make install
```

`make install` links `rex-canvas` into `~/.local/bin`. It also links the agent skill into `~/.claude/skills` and `~/.codex/skills`, if you have those folders. `make uninstall` removes the links.

## Try the demo

Run this in a Rex tab:

```sh
rex-canvas demo
```

Click **WebSocket stream**, then run `rex-canvas state` to see what an agent sees. Each `rex-canvas demo next` answers another question by changing the same canvas:

1. What happens when the connection drops?
2. What happens when packets arrive out of order?
3. Let me change the network latency.
4. Where is buffering implemented?
5. What happens if we double the buffer?

The pipeline and its code are made up for the demo. It works offline.

## Try the two-pane playground

After `make`, run this from the checkout with Rex and Node 24 or later on your PATH.

```sh
python3 scripts/playground/show.py
```

A new Rex tab opens with the packet simulator on the left. On the right, choose a buffer size, comment on the proposed diff and approve a replay of ten simulated streams. Stop the replay at any time. The demo changes only the simulator and keeps its own temporary canvas history.

## Use it with an agent

Ask Claude Code or Codex to show you something in a canvas. The agent follows [the skill](skills/rex-canvas/SKILL.md). [examples/api-performance.json](examples/api-performance.json) is a complete small document, and `rex-canvas schema` prints every field.

**Ask agent** opens a message that you can edit. It goes to the terminal that opened the canvas, whichever pane has focus. Rex Canvas sends it only while the same agent process is running there and accepting pastes. Otherwise it tells you to copy the message. Nothing is sent until you press **Send** or **Paste without sending**.

## Ask, approve, review and run

From a Rex terminal, try one command at a time. Each uses the current pane or opens one beside the terminal. An explicit `--canvas ID` targets a canvas already visible in exactly one pane.

```sh
rex-canvas ask "Which environment?" Local Staging
rex-canvas ask "What should change?"
rex-canvas ask - <<'JSON'
[{"prompt":"Which build?","choices":["Debug","Release"]},
 {"prompt":"What should we test first?"}]
JSON

rex-canvas approve "Publish the draft?" "Audience is the whole team."
git diff --no-color | rex-canvas review - "Check these changes"
rex-canvas review plan.md
rex-canvas run -- npm test
rex-canvas render examples/pricing.html
```

Each waiting command gets its own request ID. Use the selector at the top of the panel to switch between requests. Hide the panel to see the canvas. Closing the pane, switching canvases or disconnecting the caller cancels outstanding requests. The runtime keeps them in memory and sends replies directly to the caller. Visible text can appear in screenshots and terminal captures.

| Command | JSON result |
|---|---|
| `ask` | `answered` with `answers` in prompt order. Each step takes one choice or free text. |
| `approve` | `approved` or `denied` with an optional `note`. The caller decides how to act on it. |
| `review` | `approved` or `changes_requested` with optional `note` and `comments`. Select any line to comment. Keys are one-based line numbers in the supplied text, including diff headers. Limit 256 KiB and 4,000 lines. |
| `run` | `completed` or `failed` with `exitCode` and the last 16 KiB of combined output in `log`. A percentage in the output updates the progress bar. |
| `render` | Same as `open`, including document storage and versioning. |

Read `status` on stdout. Denial, requested changes and cancellation exit with code 7. Only an explicit `approved` applies to that proposal. These decisions are for coordination between trusted local processes. They do not enforce access control.

`run` immediately starts the executable from the invoking CLI with its working directory and environment. Use it for authorized, noninteractive commands. Stop terminates the process group. Detached jobs may survive. Keep secrets out of arguments, output, review files and questions.

## Fetch Sentry events

```sh
rex-canvas secret sentry my-org my-project
```

A separate macOS dialog asks permission each time. Enter a token with `project:read` or leave the field blank to use a saved token for that project. Saving to Keychain is optional and happens after a successful fetch. To remove it, delete the matching `rex-canvas.sentry.io` item in Keychain Access.

The helper only calls the [Sentry Cloud project error events endpoint](https://docs.sentry.io/api/events/list-a-projects-error-events/) and refuses redirects. The token stays out of WebKit, the runtime socket and CLI results. The caller receives up to ten event summaries. Titles may contain sensitive data. No other service or custom URL is supported.

## Change a mockup by clicking it

Open the example page, or any HTML file that has its styles and scripts inside it:

```sh
rex-canvas open examples/pricing.html
```

The page works as it would in a browser. To change part of it:

1. Turn on **Select**, then click an element. The arrow keys move to its parent, its first child, or the elements beside it.
2. Tell the agent what to change, in the terminal or with **Ask agent**. `rex-canvas state` gives the agent the element, its line, its styles, and the CSS rules that set them.
3. When the agent saves the file, the page updates in place. It keeps your scroll position and your selection.

To ask for several changes at once, use **Add note** on each element. To try a size, a color, or some padding yourself, use **Adjust**. Adjustments show in the preview, and the file stays as it was. **Write message** turns the notes and adjustments into one message that you can edit before you send it.

If a save changes only styles or attributes, the page keeps running. Any other change restarts the page. A restart puts back your scroll position and what you typed, but anything else the page's scripts were holding is lost.

Each save makes a new version of the canvas. `rex-canvas restore` brings an old version back to the canvas and leaves the file alone.

## How changes merge

- Items with an `id` merge into the item with the same `id`. New ids are added.
- `"$remove": true` deletes an item, and `null` clears a field.
- A patch applies completely or not at all. Each patch makes one new version.
- With `--base N`, a patch fails if the canvas is no longer at version N.
- If an update removes what you selected, the selection clears and the pane says so.

## What is stored, and where

Canvases, their history, and your selections are in `~/Library/Application Support/rex-canvas`. Only your user account can read them. Set `REX_CANVAS_HOME` to use another folder.

`rex-canvas delete CANVAS` deletes a canvas and its history. To delete everything, run `rex-canvas stop` and remove the folder. A background process starts when needed and stops after 30 minutes without a pane.

The page in the pane has no network access. It can report clicks, slider moves, request responses and the message you chose to send. It can't run commands or read files.

A mockup runs in a sandboxed frame inside that page. It can't load anything, open links, or reach the rest of the canvas. While **Select** is on, a hostile page could lie about what you selected, so read the message before you send it. What you type into a mockup is kept in memory and never saved.

`rex-canvas export FILE` writes one HTML file that works offline. The file contains the whole document, including any source text. It leaves out your unsent message, the terminal it came from, and other canvases.

## Limits

- The pane is a Mac window placed over a Rex pane. Rex on a phone or another computer shows a short note instead.
- Simulations cover two models: a jitter buffer, and an ordered queue behind TCP.
- A mockup must be one HTML file under 2 MB. The canvas can't show a page from a development server, such as a React app that Vite serves. The pane lists the files that a page tried to load.
- When a mockup's script fails, the pane says so but can't show the error. WebKit hides it from sandboxed pages. Open the file in a browser to see it.
- A mockup with an endless loop freezes the pane. `rex-canvas close` still closes it.

## Develop

```sh
make test
```

This runs the offline Swift checks, the Go tests, the type check, the unit tests, and browser tests against the real background process. The browser tests need Chromium. If it's missing, run `npx playwright install chromium-headless-shell` in `web`. Set `ENGINE=webkit` to run them in the engine that the pane uses.

`main.go` is the command line, `server.go` the background process, `doc.go` the document rules, `files.go` the code that follows HTML files, and `rex.go` the calls to Rex. `web/src` is the page and `host` is the Mac window. `web/src/frame.ts` runs inside each mockup.

## Where the code came from

`host/Tracker.swift` and `host/TerminalSnapshot.swift` are copied from Rex Explain. The tracker includes code from RexWeb by Jordan Coeyman, under the MIT license in [LICENSE-RexWeb](LICENSE-RexWeb). The page bundles React, React Flow, dagre, ECharts, Shiki, markdown-it, and parse5. Their licenses are inside the built page and every export.

## License

[MIT](LICENSE). The code adapted from RexWeb keeps [its own MIT notice](LICENSE-RexWeb).
