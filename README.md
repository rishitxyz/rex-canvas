# Rex Canvas

Rex Canvas gives a coding agent a pane it can draw in. Ask how something works and the agent opens a diagram beside your terminal. Ask a follow-up and it changes that diagram, while your selection, zoom, and sliders stay where you left them.

It needs macOS and Rex. It works with Rex Server 1.0.1 and uses no preview features.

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

## Use it with an agent

Ask Claude Code or Codex to show you something in a canvas. The agent follows [the skill](skills/rex-canvas/SKILL.md). [examples/api-performance.json](examples/api-performance.json) is a complete small document, and `rex-canvas schema` prints every field.

**Ask agent** opens a message that you can edit. It goes to the terminal that opened the canvas, whichever pane has focus. Rex Canvas sends it only while the same agent process is running there and accepting pastes. Otherwise it tells you to copy the message. Nothing is sent until you press **Send** or **Paste without sending**.

## How changes merge

- Items with an `id` merge into the item with the same `id`. New ids are added.
- `"$remove": true` deletes an item, and `null` clears a field.
- A patch applies completely or not at all. Each patch makes one new version.
- With `--base N`, a patch fails if the canvas is no longer at version N.
- If an update removes what you selected, the selection clears and the pane says so.

## What is stored, and where

Canvases, their history, and your selections are in `~/Library/Application Support/rex-canvas`. Only your user account can read them. Set `REX_CANVAS_HOME` to use another folder.

`rex-canvas delete CANVAS` deletes a canvas and its history. To delete everything, run `rex-canvas stop` and remove the folder. A background process starts when needed and stops after 30 minutes without a pane.

The page in the pane has no network access. It can report clicks, slider moves, and the message you chose to send. It can't run commands or read files.

`rex-canvas export FILE` writes one HTML file that works offline. The file contains the whole document, including any source text. It leaves out your unsent message, the terminal it came from, and other canvases.

## Limits

- The pane is a Mac window placed over a Rex pane. Rex on a phone or another computer shows a short note instead.
- Simulations cover two models: a jitter buffer, and an ordered queue behind TCP.
- Agents can't add custom HTML components yet.

## Develop

```sh
make test
```

This runs the Go tests, the type check, the simulation tests, and browser tests against the real background process. The browser tests need Chromium. If it's missing, run `npx playwright install chromium-headless-shell` in `web`. Set `ENGINE=webkit` to run them in the engine that the pane uses.

`main.go` is the command line, `server.go` the background process, `doc.go` the document rules, and `rex.go` the calls to Rex. `web/src` is the page and `host` is the Mac window.

## Where the code came from

`host/Tracker.swift` and `host/TerminalSnapshot.swift` are copied from Rex Explain. The tracker includes code from RexWeb by Jordan Coeyman, under the MIT license in [LICENSE-RexWeb](LICENSE-RexWeb). The page bundles React, React Flow, dagre, ECharts, Shiki, and markdown-it. Their licenses are inside the built page and every export.

## License

[MIT](LICENSE). The code adapted from RexWeb keeps [its own MIT notice](LICENSE-RexWeb).
