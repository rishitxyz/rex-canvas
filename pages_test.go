package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const mock = `{"title":"Mock","components":[{"type":"html","id":"page","path":"a.html"},{"type":"slider","id":"n","label":"N","min":0,"max":9,"value":1}],
  "sources":{"a.html":{"text":"<p>one</p>"}}}`

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for range 100 {
		if ok() {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("never happened: %s", what)
}

func TestPagesAreChecked(t *testing.T) {
	for name, c := range map[string][3]string{
		"missing": {`"a.html":{`, `"b.html":{`, `"a.html" isn't in sources`},
		"excerpt": {`"text":"<p>one</p>"`, `"text":"<p>one</p>","start":4`, "needs the whole file"},
		"typo":    {`"path":"a.html"`, `"path":"a.html","widht":390`, "widht"},
	} {
		_, err := parseDoc([]byte(strings.Replace(mock, c[0], c[1], 1)))
		if code(err) != "invalid" || !strings.Contains(err.Error(), c[2]) {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func TestSavedPagesBecomeVersions(t *testing.T) {
	start(t)
	file := filepath.Join(t.TempDir(), "a.html")
	write := func(body string) {
		if err := os.WriteFile(file, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("<p>one</p>")
	agent := dial(t)
	must(t, agent, "open", object{"doc": doc(t, mock), "files": object{"a.html": file, "unused.py": "/x/unused.py"}})
	user := pane(t, "mock")
	must(t, user, "ui", object{"canvas": "mock", "patch": object{
		"selection": object{"component": "page", "item": "p", "data": object{"element": "p", "source": object{"path": "a.html", "line": 1.0}, "ref": object{"near": "x"}}},
		"notes":     object{"n1": object{"component": "page", "item": "p", "text": "bolder"}, "n2": object{"component": "page", "item": "p", "text": ""}},
		"edits":     object{"page": object{"p": object{"changes": object{"font-size": object{"from": "1px", "to": "2px"}}}}},
	}})
	state := func() object { return must(t, agent, "state", object{"canvas": "mock"}) }
	if files := state()["files"].(object); len(files) != 1 {
		t.Fatalf("only pages are followed, got %v", files)
	}
	write("<p>two</p>")
	now := state()
	if now["revision"] != 2.0 {
		t.Fatalf("state should see the save at once, got v%v", now["revision"])
	}
	sel := now["selection"].(object)
	if sel["element"] != "p" || sel["ref"] != nil || sel["data"] != nil {
		t.Errorf("selection: %v", sel)
	}
	if n := list(now, "notes"); len(n) != 1 || n[0].(object)["note"] != "bolder" {
		t.Errorf("notes: %v", n)
	}
	if a := list(now, "adjustments"); len(a) != 1 || a[0].(object)["item"] != "p" {
		t.Errorf("adjustments: %v", a)
	}
	revision := func() float64 {
		return must(t, agent, "get", object{"canvas": "mock"})["revision"].(float64)
	}

	// The runtime follows on its own too, and a half-saved file is ignored.
	write("")
	time.Sleep(500 * time.Millisecond)
	if revision() != 2 {
		t.Fatal("an empty file is a save in progress")
	}
	write("<p>three</p>")
	eventually(t, "a save reaches history without a command", func() bool {
		var h []any
		agent.call("history", object{"canvas": "mock"}, &h)
		return h[len(h)-1].(object)["action"] == "save a.html"
	})

	// A save doesn't make a patch stale, but another patch does.
	set := func(base int, title string) error {
		return agent.call("patch", object{"canvas": "mock", "base": base, "ops": []any{object{"title": title}}}, nil)
	}
	if err := set(1, "New"); err != nil {
		t.Fatal(err)
	}
	if err := set(1, "Newer"); code(err) != "stale_revision" {
		t.Fatalf("got %v", err)
	}

	// Restoring an old version holds until the file changes again.
	must(t, agent, "restore", object{"canvas": "mock", "revision": 1})
	at := revision()
	time.Sleep(500 * time.Millisecond)
	if revision() != at {
		t.Fatal("the file undid a restore")
	}
	os.Remove(file)
	if p := text(state()["files"].(object)["a.html"].(object), "problem"); !strings.Contains(p, "gone") {
		t.Errorf("problem: %q", p)
	}
	write("<p>four</p>")
	if state()["revision"] != at+1 || text(state()["files"].(object)["a.html"].(object), "problem") != "" {
		t.Error("the file came back")
	}

	// Removing the page stops following it and drops what pointed into it.
	must(t, agent, "patch", object{"canvas": "mock", "ops": []any{object{"remove": "page"}}})
	last := state()
	if last["files"] != nil || last["notes"] != nil || last["adjustments"] != nil || last["selection"] != nil {
		t.Errorf("left over: %v", last)
	}
}

func TestOpeningAFile(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, ".git"), 0o700)
	os.MkdirAll(filepath.Join(dir, "mocks"), 0o700)
	file := filepath.Join(dir, "mocks", "a.html")
	os.WriteFile(file, []byte("<p>hi</p>"), 0o600)
	followed = map[string]string{}
	d, err := readDoc(file)
	if err != nil || text(d, "title") != "mocks/a.html" || followed["mocks/a.html"] != resolved(file) {
		t.Fatalf("%v %v %v", d, followed, err)
	}
	if strings.Contains(exportHTML(d), dir) {
		t.Error("the export has a local path")
	}
	json := filepath.Join(dir, "c.json")
	os.WriteFile(json, []byte(`{"title":"T","components":[{"type":"html","id":"p","path":"mocks/a.html"}]}`), 0o600)
	if d, err = readDoc(json); err != nil || !strings.Contains(pack(d["sources"]), "hi") {
		t.Fatalf("%v %v", d, err)
	}
}
