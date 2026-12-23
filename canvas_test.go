package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

const pipeline = `{"title":"Pipeline","components":[
  {"type":"tabs","id":"views","tabs":[
    {"id":"map","label":"Architecture","components":[{"type":"graph","id":"flow","nodes":[
      {"id":"mic","label":"Microphone"},{"id":"socket","label":"WebSocket","text":"Carries audio","source":{"path":"a.ts","line":2}}],
      "edges":[{"from":"mic","to":"socket"}]}]},
    {"id":"code","label":"Source","components":[{"type":"source","id":"viewer","path":"a.ts"}]}]},
  {"type":"slider","id":"latency","label":"Latency","min":0,"max":400,"value":80}],
  "sources":{"a.ts":{"text":"one\ntwo\nthree\n"}}}`

func doc(t *testing.T, raw string) object {
	t.Helper()
	d, err := parseDoc([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func code(err error) string {
	var f *Failure
	if errors.As(err, &f) {
		return f.Code
	}
	return fmt.Sprint(err)
}

func change(raw string) object {
	var o object
	if err := json.Unmarshal([]byte(raw), &o); err != nil {
		panic(err)
	}
	return o
}

func TestBriefExampleIsValid(t *testing.T) {
	raw, err := os.ReadFile("examples/api-performance.json")
	if err != nil {
		t.Fatal(err)
	}
	doc(t, string(raw))
}

func TestInvalidDocumentsSayWhere(t *testing.T) {
	for name, c := range map[string]struct{ from, to, want string }{
		"unknown type":   {`"type":"slider"`, `"type":"dial"`, "components/1/type"},
		"missing label":  {`"label":"Latency",`, ``, "components/1: missing property 'label'"},
		"typo":           {`"min":0`, `"minn":0`, "minn"},
		"duplicate id":   {`"id":"latency"`, `"id":"flow"`, `"flow" is already used at components/0/tabs/0/components/0`},
		"duplicate node": {`"id":"mic"`, `"id":"socket"`, `duplicate id "socket"`},
		"dangling edge":  {`"to":"socket"`, `"to":"sockt"`, `no node has the id "sockt"`},
		"missing source": {`{"path":"a.ts","line":2}`, `{"path":"b.ts","line":2}`, `"b.ts" isn't in sources (have: a.ts)`},
		"line too far":   {`"line":2`, `"line":4`, "which has lines 1-3"},
		"bad json":       {`"min":0,`, `"min":0,,`, "line 7"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := parseDoc([]byte(strings.Replace(pipeline, c.from, c.to, 1)))
			if code(err) != "invalid" || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("got %v, want it to mention %s", err, c.want)
			}
		})
	}
}

func TestUpdateMergesByID(t *testing.T) {
	before := doc(t, pipeline)
	after, err := apply(before, []Op{{Update: "flow", With: change(`{"nodes":[
		{"id":"socket","kind":"service"},{"id":"retry","label":"Retry"}],
		"edges":[{"from":"socket","to":"retry"}]}`)}})
	if err != nil {
		t.Fatal(err)
	}
	nodes := objects(component(after, "flow"), "nodes")
	if len(nodes) != 3 || nodes[1]["text"] != "Carries audio" || nodes[1]["kind"] != "service" {
		t.Fatalf("existing nodes should keep what the change didn't mention: %v", nodes)
	}
	if n := len(objects(component(after, "flow"), "edges")); n != 2 {
		t.Fatalf("got %d edges", n)
	}
	if got := changed(before, after); !reflect.DeepEqual(got, []string{"flow"}) {
		t.Fatalf("changed = %v", got)
	}
	if len(objects(component(before, "flow"), "nodes")) != 2 {
		t.Fatal("the original document changed")
	}
}

func TestPatchIsAllOrNothing(t *testing.T) {
	before := doc(t, pipeline)
	same := pack(before)
	_, err := apply(before, []Op{{Update: "latency", With: object{"value": 90.0}}, {Remove: "nope"}})
	if code(err) != "not_found" || !strings.Contains(err.Error(), "Step 2") || pack(before) != same {
		t.Fatal(err)
	}
	// Removing a node an edge still uses would leave a broken graph.
	_, err = apply(before, []Op{{Update: "flow", With: change(`{"nodes":[{"id":"mic","$remove":true}]}`)}})
	if code(err) != "invalid" {
		t.Fatal(err)
	}
}

func TestAppendPlacement(t *testing.T) {
	note := func(id string) []any { return []any{object{"type": "markdown", "id": id, "text": "x"}} }
	after, err := apply(doc(t, pipeline), []Op{{Append: note("end")}, {Append: note("inside"), Into: "views/map"}, {Append: note("mid"), After: "views"}})
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(componentIDs(after), " "); got != "views flow inside viewer mid latency end" {
		t.Fatal(got)
	}
}

func TestReconcileOnlyDropsWhatIsGone(t *testing.T) {
	before := doc(t, pipeline)
	ui := func() object {
		return change(`{"selection":{"component":"flow","item":"socket","label":"WebSocket"},"tabs":{"views":"map"},
			"inputs":{"latency":300},"views":{"flow":{"x":4,"y":5,"zoom":2}},"draft":{"text":"hi"}}`)
	}
	grown, _ := apply(before, []Op{{Update: "flow", With: change(`{"nodes":[{"id":"retry","label":"Retry"}]}`)}})
	if p := reconcile(ui(), grown, 2); len(p) != 0 {
		t.Fatalf("adding a node should disturb nothing, got %v", p)
	}
	shrunk, err := apply(before, []Op{{Update: "flow", With: change(`{"nodes":[{"id":"socket","$remove":true}],"edges":[{"id":"mic->socket","$remove":true}]}`)},
		{Update: "latency", With: object{"max": 200.0}}})
	if err != nil {
		t.Fatal(err)
	}
	after := mergeUI(ui(), reconcile(ui(), shrunk, 2))
	if after["selection"] != nil || after["lost"].(object)["label"] != "WebSocket" {
		t.Fatalf("a removed selection should be reported as lost: %v", after)
	}
	if after["inputs"].(object)["latency"] != 200.0 || after["draft"] == nil || after["views"].(object)["flow"] == nil {
		t.Fatalf("unrelated state should survive: %v", after)
	}
}

// start runs the real server on a real socket in a private folder.
func start(t *testing.T) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "rcv")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("REX_CANVAS_HOME", dir)
	t.Cleanup(func() { os.RemoveAll(dir) })
	boot(t)
}

func boot(t *testing.T) {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- serve() }()
	for i := 0; ; i++ {
		if conn, err := net.Dial("unix", socketPath()); err == nil {
			conn.Close()
			break
		}
		if i > 200 {
			t.Fatal("no socket")
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Cleanup(func() { stop(t); <-done })
}

func stop(t *testing.T) {
	if conn, err := net.Dial("unix", socketPath()); err == nil {
		newLink(conn).call("shutdown", nil, nil)
		conn.Close()
		time.Sleep(60 * time.Millisecond)
	}
}

func dial(t *testing.T) *Link {
	t.Helper()
	conn, err := net.Dial("unix", socketPath())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	return newLink(conn)
}

func must(t *testing.T, l *Link, method string, p object) object {
	t.Helper()
	var out object
	if err := l.call(method, p, &out); err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	return out
}

func pane(t *testing.T, canvas string) *Link {
	l := dial(t)
	must(t, l, "hello", object{"role": "pane", "block": "block:pane", "canvas": canvas})
	return l
}

func TestStaleChangesAreRefused(t *testing.T) {
	start(t)
	l := dial(t)
	must(t, l, "open", object{"doc": doc(t, pipeline)})
	update := func(base int, v float64) error {
		return l.call("patch", object{"canvas": "pipeline", "base": base, "ops": []Op{{Update: "latency", With: object{"value": v}}}}, nil)
	}
	if err := update(1, 90); err != nil {
		t.Fatal(err)
	}
	err := update(1, 100)
	if code(err) != "stale_revision" || !strings.Contains(err.Error(), "[latency]") || !strings.Contains(err.Error(), "--base 2") {
		t.Fatal(err)
	}
	if err := update(2, 100); err != nil {
		t.Fatal(err)
	}
}

func TestConcurrentClients(t *testing.T) {
	start(t)
	must(t, dial(t), "open", object{"doc": doc(t, pipeline)})
	var wg sync.WaitGroup
	for i := range 20 {
		l := dial(t)
		wg.Go(func() {
			node := object{"id": fmt.Sprint("n", i), "label": "n"}
			if err := l.call("patch", object{"canvas": "pipeline", "ops": []Op{{Update: "flow", With: object{"nodes": []any{node}}}}}, nil); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	got := must(t, dial(t), "get", object{"canvas": "pipeline", "component": "flow"})
	if got["revision"] != 21.0 || len(objects(got["component"].(object), "nodes")) != 22 {
		t.Fatalf("lost a change: %v", got["revision"])
	}
}

func TestUserStateSurvivesChangesAndRestarts(t *testing.T) {
	start(t)
	l := dial(t)
	must(t, l, "open", object{"doc": doc(t, pipeline)})
	p := pane(t, "pipeline")
	must(t, p, "ui", object{"canvas": "pipeline", "patch": change(`{"selection":{"component":"flow","item":"socket"},"inputs":{"latency":250},"views":{"flow":{"x":1,"y":2,"zoom":1.5}}}`)})
	must(t, l, "patch", object{"canvas": "pipeline", "ops": []Op{{Update: "flow", With: change(`{"nodes":[{"id":"retry","label":"Retry"}]}`)}}})
	p.conn.Close()
	stop(t)
	boot(t)
	state := must(t, dial(t), "state", object{"canvas": "pipeline"})
	sel := state["selection"].(object)
	if sel["label"] != "WebSocket" || sel["source"].(object)["line"] != 2.0 || state["inputs"].(object)["latency"] != 250.0 || state["revision"] != 2.0 {
		t.Fatalf("%v", state)
	}
	// The next selection keeps nothing from this one.
	p = pane(t, "pipeline")
	for _, sel := range []string{`{"component":"flow","item":"socket","data":{"generated":true}}`, `{"component":"flow","item":"retry"}`} {
		must(t, p, "ui", object{"canvas": "pipeline", "patch": change(`{"selection":` + sel + `}`)})
	}
	if sel := must(t, dial(t), "state", object{"canvas": "pipeline"})["selection"].(object); sel["item"] != "retry" || sel["generated"] != nil {
		t.Fatalf("%v", sel)
	}
}

func TestHistoryAndRestoreKeepLaterWork(t *testing.T) {
	start(t)
	l := dial(t)
	must(t, l, "open", object{"doc": doc(t, pipeline)})
	must(t, l, "patch", object{"canvas": "pipeline", "ops": []Op{{Remove: "latency"}}})
	must(t, l, "restore", object{"canvas": "pipeline", "revision": 1})
	var versions []Version
	if err := l.call("history", object{"canvas": "pipeline"}, &versions); err != nil || len(versions) != 3 || versions[2].Action != "restore v1" {
		t.Fatal(versions, err)
	}
	if got := must(t, l, "get", object{"canvas": "pipeline"}); component(got["doc"].(object), "latency") == nil {
		t.Fatal("the slider should be back")
	}
	// Reopening an unchanged document isn't a new version.
	if got := must(t, l, "open", object{"doc": doc(t, pipeline)}); got["revision"] != 3.0 {
		t.Fatal(got)
	}
}

func TestSameTitleInAnotherProjectIsAnotherCanvas(t *testing.T) {
	start(t)
	l := dial(t)
	a := must(t, l, "open", object{"doc": doc(t, pipeline), "project": "/a"})
	b := must(t, l, "open", object{"doc": doc(t, pipeline), "project": "/b"})
	again := must(t, l, "open", object{"doc": doc(t, pipeline), "project": "/a"})
	if a["canvas"] != "pipeline" || b["canvas"] != "pipeline-2" || again["canvas"] != "pipeline" {
		t.Fatal(a, b, again)
	}
}

func TestPaneCannotActAsAnAgent(t *testing.T) {
	start(t)
	must(t, dial(t), "open", object{"doc": doc(t, pipeline)})
	p := pane(t, "pipeline")
	for _, method := range []string{"patch", "open", "delete", "shutdown", "snapshot", "get"} {
		if err := p.call(method, object{"canvas": "pipeline"}, nil); code(err) != "protocol" {
			t.Errorf("%s: %v", method, err)
		}
	}
	if err := p.call("ui", object{"canvas": "pipeline", "patch": object{"doc": 1}}, nil); code(err) != "protocol" {
		t.Error(err)
	}
}

// fakeRex answers like Rex and records what would reach the terminal.
func fakeRex(t *testing.T, pid int, name string, paste bool) Origin {
	t.Helper()
	dir := t.TempDir()
	script := fmt.Sprintf(`#!/bin/sh
case "$*" in
*process*) echo '{"foreground":{"pid":%d,"name":"%s","path":"/bin/%s"}}' ;;
*modes*) echo '{"modes":[{"name":"bracketed_paste","set":%v}]}' ;;
*write*) echo "$*" > %s/args; cat > %s/written ;;
esac`, pid, name, name, paste, dir, dir)
	path := filepath.Join(dir, "rex")
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return Origin{Rex: path, Block: "block:agent", Agent: &Process{42, "claude", "/bin/claude"}}
}

func TestRepliesReachOnlyTheOriginalAgent(t *testing.T) {
	sent := func(o Origin) string {
		raw, _ := os.ReadFile(filepath.Join(filepath.Dir(o.Rex), "written"))
		return string(raw)
	}
	for name, o := range map[string]Origin{
		"another process": fakeRex(t, 43, "claude", true),
		"now a shell":     fakeRex(t, 42, "zsh", true),
		"no paste mode":   fakeRex(t, 42, "claude", false),
	} {
		if err := deliver(o, "send", "hello"); code(err) != "refused" || sent(o) != "" {
			t.Errorf("%s: %v, wrote %q", name, err, sent(o))
		}
	}
	o := fakeRex(t, 42, "claude", true)
	if err := deliver(o, "send", "escape \x1b[201~ rm -rf"); code(err) != "refused" || sent(o) != "" {
		t.Error("control characters must never reach the terminal")
	}
	if err := deliver(o, "paste", "why?\nreally"); err != nil || !strings.Contains(sent(o), `[200~why?\nreally`) || strings.Contains(sent(o), `\r`) {
		t.Errorf("%v %q", err, sent(o))
	}
	if err := deliver(o, "send", "why?"); err != nil || !strings.HasSuffix(strings.TrimSpace(sent(o)), `[201~\r"}`) {
		t.Errorf("%v %q", err, sent(o))
	}
}

func TestAnotherTerminalNeverTakesOverReplies(t *testing.T) {
	c := &Canvas{Origin: Origin{Block: "block:a", Agent: &Process{1, "claude", "/c"}}}
	s := &Server{}
	s.adopt(c, &Origin{Block: "block:b", Agent: &Process{2, "codex", "/x"}})
	if c.Origin.Agent.PID != 1 {
		t.Fatal("block:b took over")
	}
	s.adopt(c, &Origin{Block: "block:a", Agent: &Process{3, "claude", "/c"}})
	if c.Origin.Agent.PID != 3 {
		t.Fatal("a restarted agent in the same terminal should be followed")
	}
}

func TestShellsAreNotAgents(t *testing.T) {
	for name, shell := range map[string]bool{"zsh": true, "-zsh": true, "bash": true, "fish": true, "sh": true, "nu": true, "login": true, "claude": false, "codex": false, "node": false} {
		if shells.MatchString(name) != shell {
			t.Error(name)
		}
	}
}

func TestExportLeavesOutPrivateThings(t *testing.T) {
	old := viewerHTML
	defer func() { viewerHTML = old }()
	viewerHTML = "<body><!--document--></body>"
	d := doc(t, strings.Replace(pipeline, `"sources":{`, `"sources":{"secret.env":{"text":"KEY"},`, 1))
	component(d, "latency")["text"] = "</script><script>alert(1)</script>"
	page := exportHTML(d)
	if strings.Contains(page, "secret.env") || strings.Count(page, "</script>") != 1 || !strings.Contains(page, "a.ts") {
		t.Fatal(page)
	}
}
