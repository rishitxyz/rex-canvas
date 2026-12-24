"""Launch the two-pane Rex Canvas playground from a built checkout."""

import json
import os
import shutil
import subprocess as sp
import sys
import tempfile
import time
from pathlib import Path

root = Path(__file__).resolve().parents[2]
os.chdir(root)
here = Path(__file__).resolve().parent
cli = str(root / "dist/rex-canvas")


def call(*args, data=None):
    p = sp.run([cli, *args], input=data, capture_output=True, text=True)
    if p.returncode == 7:
        raise InterruptedError()
    if p.returncode:
        raise SystemExit(p.stderr or str(p.returncode))
    return json.loads(p.stdout)


def docs(check=False):
    base = Path("examples/transcription")
    left = json.loads((base / "1-open.json").read_text())["open"]
    left.update(
        id="audio-lab",
        title="How much buffering is enough?",
        notice="Simulated audio stream · Drag the sliders, then compare both presets.",
    )
    for src in left["sources"].values():
        src["text"] = (base / src.pop("file")).read_text()
    sim = json.loads((base / "3-out-of-order.json").read_text())["steps"][0]["append"][
        0
    ]
    sim["params"].update(buffer={"$ref": "delay"}, jitter={"$ref": "spread"})
    sim["title"] = "Packet timeline"
    compare = json.loads((base / "6-double-the-buffer.json").read_text())["steps"][0][
        "append"
    ][0]
    compare["assumptions"][1] = (
        "Both presets use the same jitter slider and random seed."
    )

    def slider(id, label, value):
        return dict(
            type="slider",
            id=id,
            label=label,
            value=value,
            min=0,
            max=200,
            step=10,
            unit="ms",
        )

    tabs = left["components"][0]["tabs"]
    tabs.insert(
        0,
        dict(
            id="lab",
            label="Simulator",
            components=[
                slider("delay", "Playback buffer", 60),
                slider("spread", "Network jitter", 120),
                sim,
            ],
        ),
    )
    tabs.insert(1, dict(id="presets", label="Compare", components=[compare]))
    right = dict(
        id="audio-review",
        title="Tune the transcription pipeline",
        notice="Local demo · Decisions affect only this simulation.",
        components=[
            dict(
                id="flow",
                type="graph",
                nodes=[
                    dict(id=a, label=b, text=c)
                    for a, b, c in [
                        ("choose", "Choose", "Pick a candidate buffer size."),
                        (
                            "review",
                            "Review",
                            "Comment on a line in the proposed change.",
                        ),
                        ("approve", "Approve", "Decide whether to run the simulation."),
                        ("replay", "Replay", "Watch the progress or stop the replay."),
                    ]
                ],
                edges=[
                    {"from": a, "to": b}
                    for a, b in [
                        ("choose", "review"),
                        ("review", "approve"),
                        ("approve", "replay"),
                    ]
                ],
            ),
            dict(
                type="markdown",
                id="stage",
                text="**01  /  Choose a buffer**\n\nShort buffers reduce delay. Longer buffers let more packets arrive in time. Try the simulator on the left before choosing below.",
            ),
        ],
    )
    for doc in [left, right]:
        raw = json.dumps(doc)
        if check:
            print(call("check", "-", data=raw))
        else:
            print(call("open", "-", "--no-pane", data=raw))


def guide(node):
    def req(*args, data=None):
        return call(args[0], "--canvas", "audio-review", *args[1:], data=data)

    def stage(text):
        req("update", "stage", "-", data=json.dumps({"text": text}))

    for _ in range(100):
        if all(
            any(
                p.get("revision")
                for p in call("state", "--canvas", c).get("panes") or []
            )
            for c in ["audio-review", "audio-lab"]
        ):
            break
        time.sleep(0.2)
    else:
        return
    try:
        choice = req(
            "ask",
            "Which playback buffer should we try?",
            "30 ms · Lower delay",
            "90 ms · Balanced",
            "120 ms · Fewer gaps",
        )
        size = int(choice["answers"][0].split()[0])
        stage(
            "**02  /  Review the proposal**\n\nClick a line to leave a comment. The example source file stays untouched."
        )
        diff = f"--- a/jitter_buffer.py\n+++ b/jitter_buffer.py\n@@ -8,2 +8,2 @@\n PACKET_MS = 20\n-BUFFER_MS = 60\n+BUFFER_MS = {size}\n"
        review = req("review", "-", f"Try a {size} ms buffer", data=diff)
        stage(
            f"**03  /  Confirm the replay**\n\nReview accepted with {len(review.get('comments', {}))} inline comments. The original buffer was 60 ms."
        )
        req(
            "approve",
            f"Set the simulator to {size} ms and replay 10 streams?",
            "Only the left slider changes. Runs the local model with 10 seeds. No files or services are changed.",
        )
        call("set", "--canvas", "audio-lab", "delay", str(size))
        jitter = call("state", "--canvas", "audio-lab")["inputs"].get("spread", 120)
        stage(
            f"**04  /  Replay**\n\n10 simulated streams · {size} ms buffer · {jitter} ms jitter. Stop the command below at any time."
        )
        result = req(
            "run", "--", node, str(here / "replay.mjs"), str(size), str(jitter)
        )
        stage(
            "**Replay complete**\n\n"
            + result["log"].strip().splitlines()[-1]
            + "\n\nOpen **Architecture** on the left and select a node to inspect its source."
        )
    except InterruptedError:
        stage(
            "**Demo stopped**\n\nNo source files changed. The simulator is still interactive."
        )


def launch():
    rex = shutil.which("rex")
    node = shutil.which("node")
    if not rex or not node:
        raise SystemExit("Put rex and Node 24+ on PATH first.")
    # Keep the example canvases separate from the user's history.
    os.environ["REX_CANVAS_HOME"] = tempfile.mkdtemp(
        prefix="rex-playground-", dir="/tmp"
    )
    docs()

    def pane(name, *args):
        return json.loads(
            sp.check_output(
                [
                    rex,
                    *args,
                    "--json",
                    "--shell=none",
                    "--env",
                    "REX_CANVAS_HOME",
                    "-c",
                    str(root),
                    "--",
                    sys.executable,
                    str(Path(__file__).resolve()),
                    name,
                    rex,
                    node,
                ]
            )
        )

    left = pane("audio-lab", "run", "--label", "Canvas · Simulator")
    pane(
        "audio-review",
        "split",
        "--focus=false",
        "--ratio",
        "44",
        "-b",
        left["block_ids"][0],
        "--label",
        "Canvas · Review",
    )
    sp.run(
        [rex, "window", "rename", left["window_id"], "Canvas Playground"], check=True
    )


def host(name, rex, node):
    meta = json.loads(
        sp.check_output([rex, "block", "inspect", os.environ["REX_BLOCK"], "--json"])
    )
    if name == "audio-review":
        sp.Popen(
            [sys.executable, __file__, "guide", node],
            stdin=sp.DEVNULL,
            stdout=sp.DEVNULL,
        )
    binary = cli + "-host"
    socket = Path(os.environ["REX_CANVAS_HOME"]) / "canvas.sock"
    os.execv(
        binary,
        [
            binary,
            rex,
            meta["session_id"],
            meta["block"]["window_id"],
            str(socket),
            cli,
            name,
        ],
    )


if __name__ == "__main__":
    if len(sys.argv) == 1:
        launch()
    elif sys.argv[1] == "check":
        docs(check=True)
    elif sys.argv[1] == "guide":
        guide(sys.argv[2])
    elif sys.argv[1] in ("audio-lab", "audio-review"):
        host(*sys.argv[1:])
    else:
        raise SystemExit("Usage: python3 scripts/playground/show.py [check]")
