// Rex Canvas lets a coding agent build and update an interactive pane in Rex.
package main

import (
	"bufio"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

//go:embed web/dist/viewer.html
var viewerHTML string

//go:embed all:examples
var examples embed.FS

const version = "0.1.0"

const usage = `Rex Canvas: interactive panes that agents build and update.

Documents and patches are JSON files. Use - to read stdin.

  open FILE                  show a document in this tab's canvas pane. An
                             HTML file shows as a page that follows each save
  render FILE                same as open
  ask PROMPT [CHOICE ...]    wait for a choice or text. Use ask - for JSON questions
  approve ACTION [DETAILS]   wait for explicit approval or denial
  review FILE [TITLE]        request comments on a plan or unified diff
  run -- COMMAND [ARG ...]   show output and let the user cancel the command
  secret sentry ORG PROJECT  fetch recent events through a native token prompt

  show [CANVAS]              reopen the pane, or switch it to another canvas
  close                      close this tab's pane; the canvas is kept

  state                      selection, notes, adjustments, tabs and inputs
  get [COMPONENT]            one component, or the whole document
  events                     follow activity as JSON lines

  update COMPONENT FILE      merge changes into one component
  append FILE                add components (--into TABS/TAB, --after COMPONENT)
  remove COMPONENT           remove a component
  patch FILE                 apply several steps as one change
  set SLIDER VALUE           move a slider
  highlight COMPONENT [ITEM] point at a component, item, path:line, --row N, or
                             in a page, a CSS selector

  list                       every canvas
  history                    versions of a canvas
  diff V1 V2                 components that differ between two versions
  restore V                  bring back a version, as a new version
  delete CANVAS              delete a canvas and its history

  check FILE                 validate a document without opening it
  schema                     print the JSON Schema
  export FILE                write a standalone HTML file
  snapshot FILE              save a PNG of the live pane
  demo [DIR | next]          open the walkthrough, or apply its next step
  stop                       stop the background runtime
  version

Options:
  --canvas ID   act on this canvas instead of this tab's
  --base N      fail if the canvas is no longer at version N
  --new         open: always make a new canvas
  --no-pane     open: store the canvas without showing it

Results are JSON on stdout. Exit status: 1 failure, 2 usage, 3 invalid
document, 4 stale version, 5 not found, 6 Rex or the pane is unavailable,
7 declined, changes requested or cancelled.
`

var exits = map[string]int{"declined": 7, "usage": 2, "invalid": 3, "stale_revision": 4, "not_found": 5, "no_rex": 6, "not_rendered": 6}

func main() {
	if err := run(os.Args[1:]); err != nil {
		var failure *Failure
		if !errors.As(err, &failure) {
			failure = fail("failed", "%v", err)
		}
		fmt.Fprintln(os.Stderr, "rex-canvas: "+failure.Message)
		code := exits[failure.Code]
		if code == 0 {
			code = 1
		}
		os.Exit(code)
	}
}

type options struct {
	args                   []string
	canvas, into, after    string
	base, row              int
	fresh, isNew, headless bool
}

func parse(argv []string) (options, error) {
	var o options
	for i := 0; i < len(argv); i++ {
		arg := argv[i]
		if arg == "--" {
			o.args = append(o.args, argv[i+1:]...)
			break
		}
		if !strings.HasPrefix(arg, "--") {
			o.args = append(o.args, arg)
			continue
		}
		name, value, inline := strings.Cut(arg, "=")
		take := func() (string, error) {
			if inline {
				return value, nil
			}
			if i++; i >= len(argv) {
				return "", fail("usage", "%s needs a value", name)
			}
			return argv[i], nil
		}
		var err error
		number := func(into *int) {
			var s string
			if s, err = take(); err == nil {
				if *into, err = strconv.Atoi(strings.TrimPrefix(s, "v")); err != nil || *into < 1 {
					err = fail("usage", "%s needs a number from 1, not %q", name, s)
				}
			}
		}
		switch name {
		case "--canvas":
			o.canvas, err = take()
		case "--into":
			o.into, err = take()
		case "--after":
			o.after, err = take()
		case "--base":
			number(&o.base)
		case "--row":
			number(&o.row)
		case "--new":
			o.isNew = true
		case "--no-pane":
			o.headless = true
		case "--json": // Output is always JSON.
		default:
			err = fail("usage", "Unknown option %s. Run rex-canvas help.", name)
		}
		if err != nil {
			return o, err
		}
	}
	return o, nil
}

func (o options) need(min, max int, form string) error {
	if len(o.args) < min || len(o.args) > max {
		return fail("usage", "Usage: rex-canvas %s", form)
	}
	return nil
}

func (o options) arg(i int) string {
	if i < len(o.args) {
		return o.args[i]
	}
	return ""
}

func read(file string) ([]byte, error) {
	if file == "-" {
		return io.ReadAll(os.Stdin)
	}
	raw, err := os.ReadFile(file)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, fail("not_found", "%s doesn't exist", file)
	}
	return raw, err
}

func show(v any) error {
	out := json.NewEncoder(os.Stdout)
	out.SetEscapeHTML(false)
	out.SetIndent("", "  ")
	return out.Encode(v)
}

func run(argv []string) error {
	if len(argv) == 0 || argv[0] == "help" || argv[0] == "--help" || argv[0] == "-h" {
		fmt.Print(usage)
		return nil
	}
	command := argv[0]
	o, err := parse(argv[1:])
	if err != nil {
		return err
	}
	switch command {
	case "secret":
		return secret(o)
	case "serve":
		return serve()
	case "start":
		link, err := connect()
		if err == nil {
			link.conn.Close()
		}
		return err
	case "version":
		fmt.Println(version)
		return nil
	case "schema":
		_, err := os.Stdout.Write(schemaJSON)
		return err
	case "check":
		if err := o.need(1, 1, "check FILE"); err != nil {
			return err
		}
		doc, err := readDoc(o.args[0])
		if err != nil {
			return err
		}
		return show(object{"valid": true, "components": componentIDs(doc)})
	case "stop":
		conn, err := net.Dial("unix", socketPath())
		if err != nil {
			return show(object{"stopping": false})
		}
		var out any
		if err := newLink(conn).call("shutdown", nil, &out); err != nil {
			return err
		}
		return show(out)
	}
	form, known := forms[command]
	if !known {
		return fail("usage", "Unknown command %q. Run rex-canvas help.", command)
	}
	if err := o.need(form.min, form.max, form.text); err != nil {
		return err
	}
	link, err := connect()
	if err != nil {
		return err
	}
	defer link.conn.Close()
	cwd, _ := os.Getwd()
	return form.run(&session{Link: link, options: o, origin: here(), project: projectOf(cwd)})
}

type session struct {
	*Link
	options
	origin  Origin
	project string
}

type form struct {
	min, max int
	text     string
	run      func(*session) error
}

var forms map[string]form

func init() {
	forms = map[string]form{
		"render": {1, 1, "render FILE", (*session).open},
		"ask":    {1, 33, "ask PROMPT [CHOICE ...]", (*session).ask},
		"approve": {1, 2, "approve ACTION [DETAILS]", func(s *session) error {
			return s.interact(interaction{Kind: "approve", Title: s.arg(0), Body: s.arg(1)})
		}},
		"review":    {1, 2, "review FILE [TITLE]", (*session).review},
		"run":       {1, 65536, "run -- COMMAND [ARG ...]", (*session).runCommand},
		"open":      {1, 1, "open FILE", (*session).open},
		"show":      {0, 1, "show [CANVAS]", (*session).reshow},
		"close":     {0, 0, "close", (*session).close},
		"state":     {0, 0, "state", (*session).state},
		"get":       {0, 1, "get [COMPONENT]", simple("get", func(s *session, p object) error { p["component"] = s.arg(0); return nil })},
		"events":    {0, 0, "events", (*session).events},
		"update":    {2, 2, "update COMPONENT FILE", (*session).update},
		"append":    {1, 1, "append FILE [--into TABS/TAB] [--after COMPONENT]", (*session).appendTo},
		"remove":    {1, 1, "remove COMPONENT", func(s *session) error { return s.patch([]Op{{Remove: s.args[0]}}) }},
		"patch":     {1, 1, "patch FILE", (*session).patchFile},
		"set":       {2, 2, "set SLIDER VALUE", simple("set", setParams)},
		"highlight": {1, 2, "highlight COMPONENT [ITEM | --row N]", simple("highlight", highlightParams)},
		"list": {0, 0, "list", func(s *session) error {
			return s.print("list", object{})
		}},
		"history": {0, 0, "history", simple("history", nil)},
		"diff": {2, 2, "diff V1 V2", simple("diff", func(s *session, p object) (err error) {
			if p["revision"], err = versionNumber(s.args[0]); err == nil {
				p["other"], err = versionNumber(s.args[1])
			}
			return err
		})},
		"restore": {1, 1, "restore V", simple("restore", func(s *session, p object) (err error) {
			p["revision"], err = versionNumber(s.args[0])
			return err
		})},
		"delete": {1, 1, "delete CANVAS", func(s *session) error {
			return s.print("delete", object{"canvas": s.args[0]})
		}},
		"export":   {1, 1, "export FILE", (*session).export},
		"snapshot": {1, 1, "snapshot FILE", (*session).snapshot},
		"demo":     {0, 1, "demo [DIR | next]", (*session).demo},
	}
}

func simple(method string, fill func(*session, object) error) func(*session) error {
	return func(s *session) error {
		id, err := s.target()
		if err != nil {
			return err
		}
		p := object{"canvas": id}
		if fill != nil {
			if err := fill(s, p); err != nil {
				return err
			}
		}
		return s.print(method, p)
	}
}

// state waits a moment for an open pane to catch up with the last change, so
// the line numbers in a selection match the file.
func (s *session) state() error {
	id, err := s.target()
	if err != nil {
		return err
	}
	var out object
	for end := time.Now().Add(1500 * time.Millisecond); ; time.Sleep(40 * time.Millisecond) {
		if err := s.call("state", object{"canvas": id}, &out); err != nil {
			return err
		}
		sel, _ := out["selection"].(object)
		behind := sel["pending"] == true && len(list(out, "panes")) > 0
		for _, p := range objects(out, "panes") {
			behind = behind || p["revision"] != out["revision"]
		}
		if !behind || time.Now().After(end) {
			return show(out)
		}
		out = nil
	}
}

func versionNumber(s string) (int, error) {
	n, err := strconv.Atoi(strings.TrimPrefix(s, "v"))
	if err != nil || n < 1 {
		return 0, fail("usage", "Write a version like v3, not %q", s)
	}
	return n, nil
}

func setParams(s *session, p object) error {
	v, err := strconv.ParseFloat(s.args[1], 64)
	if err != nil {
		return fail("usage", "%q isn't a number", s.args[1])
	}
	p["component"], p["value"] = s.args[0], v
	return nil
}

func highlightParams(s *session, p object) error {
	p["component"], p["item"] = s.args[0], s.arg(1)
	if s.row > 0 {
		p["item"] = strconv.Itoa(s.row)
	}
	return nil
}

func (s *session) print(method string, p object) error {
	var out any
	if err := s.call(method, p, &out); err != nil {
		return err
	}
	return show(out)
}

// pane finds this tab's live canvas pane. Panes can move between tabs, so Rex
// is asked where each one is now.
func (s *session) pane() (*Pane, error) {
	var panes []Pane
	if err := s.call("panes", nil, &panes); err != nil || s.origin.Window == "" {
		return nil, err
	}
	// If this command started the runtime, open panes are still reconnecting.
	for wait := time.Now().Add(1200 * time.Millisecond); launched && len(panes) == 0 && time.Now().Before(wait); {
		time.Sleep(50 * time.Millisecond)
		if err := s.call("panes", nil, &panes); err != nil {
			return nil, err
		}
	}
	for _, p := range panes {
		if at, err := s.origin.inspect(p.Block); err == nil && at.Block.Window == s.origin.Window {
			return &p, nil
		}
	}
	return nil, nil
}

func (s *session) target() (string, error) {
	if s.canvas != "" {
		return s.canvas, nil
	}
	pane, err := s.pane()
	if err != nil {
		return "", err
	}
	if pane != nil {
		return pane.Canvas, nil
	}
	var found struct{ Canvas string }
	if err := s.call("resolve", object{"window": s.origin.Window, "project": s.project}, &found); err != nil {
		return "", err
	}
	if found.Canvas == "" {
		return "", fail("not_found", "This tab has no canvas. Open one, or name one with --canvas (see rex-canvas list).")
	}
	return found.Canvas, nil
}

type opened struct {
	Canvas   string   `json:"canvas"`
	Revision int      `json:"revision"`
	Changed  []string `json:"changed"`
	Pane     string   `json:"pane,omitempty"`
	Rendered bool     `json:"rendered"`
	Visible  bool     `json:"visible"`
	Problems []string `json:"problems,omitempty"`
}

func (s *session) open() error {
	doc, err := readDoc(s.args[0])
	if err != nil {
		return err
	}
	return s.openDoc(doc)
}

func (s *session) openDoc(doc object) error {
	var out opened
	if err := s.call("open", object{"doc": doc, "files": followed, "origin": s.origin, "project": s.project, "new": s.isNew, "fresh": s.fresh}, &out); err != nil {
		return err
	}
	if !s.headless {
		if err := s.present(&out); err != nil {
			return err
		}
	}
	return show(out)
}

func (s *session) reshow() error {
	id := s.arg(0)
	if id == "" {
		var err error
		if id, err = s.target(); err != nil {
			return err
		}
	}
	var state struct{ Revision int }
	if err := s.call("state", object{"canvas": id}, &state); err != nil {
		return err
	}
	out := opened{Canvas: id, Revision: state.Revision, Changed: []string{}}
	if err := s.present(&out); err != nil {
		return err
	}
	return show(out)
}

// present puts a canvas in this tab's pane and waits until it has drawn.
func (s *session) present(out *opened) error {
	if s.origin.Block == "" {
		return fail("no_rex", "Saved %s, but this isn't a Rex terminal, so there's nowhere to show it.", out.Canvas)
	}
	pane, err := s.pane()
	if err != nil {
		return err
	}
	if pane != nil {
		out.Pane = pane.Block
		if pane.Canvas != out.Canvas {
			if err := s.call("show", object{"block": pane.Block, "canvas": out.Canvas, "window": s.origin.Window}, nil); err != nil {
				return err
			}
		}
	} else {
		self, err := executable()
		if err != nil {
			return err
		}
		host := filepath.Join(filepath.Dir(self), "rex-canvas-host")
		if _, err := os.Stat(host); err != nil {
			return fail("not_rendered", "%s is missing. Run make in the rex-canvas checkout.", host)
		}
		raw, err := s.origin.rex("", "split", "--focus=false", "--split=right", "--shell=none", "--label", "Canvas",
			"--json", "-b", s.origin.Block, "--", host, s.origin.Rex, s.origin.Session, s.origin.Window, socketPath(), self, out.Canvas)
		if err != nil {
			return err
		}
		var made struct {
			Blocks []string `json:"block_ids"`
		}
		if err := json.Unmarshal(raw, &made); err != nil || len(made.Blocks) == 0 {
			return fail("no_rex", "Rex didn't say which pane it made")
		}
		out.Pane = made.Blocks[0]
	}
	return s.await(out)
}

func (s *session) await(out *opened) error {
	for deadline := time.Now().Add(12 * time.Second); time.Now().Before(deadline); time.Sleep(40 * time.Millisecond) {
		var panes []Pane
		if err := s.call("panes", nil, &panes); err != nil {
			return err
		}
		for _, p := range panes {
			if p.Block == out.Pane && p.Canvas == out.Canvas && p.Revision >= out.Revision {
				out.Rendered, out.Visible, out.Problems = true, p.Visible, p.Problems
				return nil
			}
		}
	}
	return fail("not_rendered", "Saved %s at v%d, but pane %s didn't draw it. Run: rex capture -b %s", out.Canvas, out.Revision, out.Pane, out.Pane)
}

func (s *session) close() error {
	pane, err := s.pane()
	if err != nil {
		return err
	}
	if pane == nil {
		return show(object{"closed": nil})
	}
	if _, err := s.origin.rex("", "block", "close", pane.Block); err != nil {
		return err
	}
	return show(object{"closed": pane.Block, "canvas": pane.Canvas})
}

func (s *session) patch(ops []Op) error {
	id, err := s.target()
	if err != nil {
		return err
	}
	out, err := s.change(id, ops)
	if err != nil {
		return err
	}
	return show(out)
}

// change applies steps and, when the canvas is on screen, waits for them to draw.
func (s *session) change(id string, ops []Op) (opened, error) {
	var out opened
	action := os.Args[1]
	if err := s.call("patch", object{"canvas": id, "base": s.base, "ops": ops, "files": followed, "origin": s.origin, "action": action}, &out); err != nil {
		return out, err
	}
	var panes []Pane
	if err := s.call("panes", nil, &panes); err != nil {
		return out, err
	}
	for _, p := range panes {
		if p.Canvas == id {
			out.Pane = p.Block
			return out, s.await(&out)
		}
	}
	return out, nil
}

// followed maps source names to the files behind them, for sources read whole.
// The runtime follows the ones that pages show.
var followed = map[string]string{}

// addPages finds the file behind each page that doesn't name a source, so
// {"type":"html","id":"a","path":"a.html"} is enough.
func addPages(components []any, sources object, dir string) object {
	walk(components, "", func(c object, _ string) {
		file := text(c, "path")
		if text(c, "type") != "html" || file == "" || sources[file] != nil {
			return
		}
		at := file
		if !filepath.IsAbs(at) {
			at = filepath.Join(dir, at)
		}
		if _, err := os.Stat(at); err != nil {
			return // It may already be in the canvas. If not, checking the document says so.
		}
		if sources == nil {
			sources = object{}
		}
		sources[file] = object{"file": file}
	})
	return sources
}

// pageDoc makes a canvas that shows one HTML file. Its name is the file's path
// in the project, so opening the file again finds the same canvas.
func pageDoc(file string, raw []byte) object {
	name := "page.html"
	if file != "-" {
		at, _ := filepath.Abs(file)
		at = resolved(at)
		name = filepath.Base(at)
		if rel, err := filepath.Rel(resolved(projectOf(filepath.Dir(at))), at); err == nil && filepath.IsLocal(rel) {
			name = filepath.ToSlash(rel)
		}
		followed[name] = at
	}
	return object{"title": name, "components": []any{object{"type": "html", "id": "page", "path": name}},
		"sources": object{name: object{"text": string(raw)}}}
}

func resolved(path string) string {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return path
}

func isPage(file string, raw []byte) bool {
	ext := strings.ToLower(filepath.Ext(file))
	return ext == ".html" || ext == ".htm" || file == "-" && strings.HasPrefix(strings.TrimSpace(string(raw)), "<")
}

// loadSources fills in sources given as {"file": "a.py", "lines": "10-80"}, so
// an agent can cite code without copying it into the document.
func loadSources(sources object, files fs.FS, dir string) error {
	for name, v := range sources {
		src, _ := v.(object)
		file := text(src, "file")
		if file == "" {
			continue
		}
		var raw []byte
		var err error
		if files != nil {
			raw, err = fs.ReadFile(files, file)
		} else {
			if !filepath.IsAbs(file) {
				file = filepath.Join(dir, file)
			}
			raw, err = os.ReadFile(file)
			if at, err := filepath.Abs(file); err == nil && text(src, "lines") == "" {
				followed[name] = resolved(at)
			}
		}
		if err != nil {
			return fail("not_found", "sources/%s: can't read %s", name, file)
		}
		if !utf8.Valid(raw) || len(raw) > maxSource {
			return fail("invalid", "sources/%s: %s isn't a text file under 2 MB", name, file)
		}
		first, body := 1, string(raw)
		if lines := text(src, "lines"); lines != "" {
			ref, err := parseSource("x:" + lines)
			all := strings.SplitAfter(strings.TrimSuffix(body, "\n"), "\n")
			if err != nil || int(ref["end"].(float64)) > len(all) || ref["line"].(float64) < 1 || ref["end"].(float64) < ref["line"].(float64) {
				return fail("invalid", "sources/%s: lines %q isn't a range within its %d lines", name, lines, len(all))
			}
			first = int(ref["line"].(float64))
			body = strings.Join(all[first-1:int(ref["end"].(float64))], "")
		}
		delete(src, "file")
		delete(src, "lines")
		src["text"] = body
		if first > 1 {
			src["start"] = float64(first)
		}
	}
	return nil
}

func folder(file string) string {
	if file == "-" {
		return "."
	}
	return filepath.Dir(file)
}

// readDoc reads a document, loads its sources and checks it.
func readDoc(file string) (object, error) {
	raw, err := read(file)
	if err != nil {
		return nil, err
	}
	if isPage(file, raw) {
		if !utf8.Valid(raw) || len(raw) > maxSource {
			return nil, fail("invalid", "%s isn't a text file under 2 MB", file)
		}
		if strings.TrimSpace(string(raw)) == "" {
			return nil, fail("invalid", "%s is empty", file)
		}
		doc := pageDoc(file, raw)
		return doc, validate(doc)
	}
	var doc object
	if err := decode(raw, &doc); err != nil {
		return nil, err
	}
	sources, _ := doc["sources"].(object)
	if sources = addPages(list(doc, "components"), sources, folder(file)); sources != nil {
		doc["sources"] = sources
	}
	if err := loadSources(sources, nil, folder(file)); err != nil {
		return nil, err
	}
	normalize(list(doc, "components"))
	return doc, validate(doc)
}

func decode(raw []byte, into any) error {
	if err := json.Unmarshal(raw, into); err != nil {
		return jsonError(raw, err)
	}
	return nil
}

func (s *session) update() error {
	raw, err := read(s.args[1])
	if err != nil {
		return err
	}
	var with object
	if err := decode(raw, &with); err != nil {
		return err
	}
	return s.load([]Op{{Update: s.args[0], With: with}}, s.args[1])
}

// appendTo accepts one component, a list of them, or components with sources.
func (s *session) appendTo() error {
	raw, err := read(s.args[0])
	if err != nil {
		return err
	}
	op := Op{Into: s.into, After: s.after}
	var any any
	if err := decode(raw, &any); err != nil {
		return err
	}
	switch v := any.(type) {
	case []interface{}:
		op.Append = v
	case object:
		if v["components"] == nil {
			op.Append = []interface{}{v}
			break
		}
		op.Append = list(v, "components")
		op.Sources, _ = v["sources"].(object)
	}
	if len(op.Append) == 0 {
		return fail("invalid", "There are no components to append")
	}
	return s.load([]Op{op}, s.args[0])
}

// patchFile accepts a list of steps, or {"base": N, "steps": [...]}.
func (s *session) patchFile() error {
	raw, err := read(s.args[0])
	if err != nil {
		return err
	}
	var ops []Op
	if strings.HasPrefix(strings.TrimSpace(string(raw)), "[") {
		err = decode(raw, &ops)
	} else {
		var file struct {
			Base  int
			Steps []Op
		}
		err = decode(raw, &file)
		ops = file.Steps
		if s.base == 0 {
			s.base = file.Base
		}
	}
	if err != nil {
		return err
	}
	if len(ops) == 0 {
		return fail("invalid", "The patch has no steps")
	}
	return s.load(ops, s.args[0])
}

// load reads the files a patch names, then applies it.
func (s *session) load(ops []Op, file string) error {
	for i := range ops {
		pages := ops[i].Append
		if with := ops[i].With; text(with, "path") != "" {
			pages = append(pages, object{"type": "html", "path": with["path"]})
		}
		ops[i].Sources = addPages(pages, ops[i].Sources, folder(file))
		if err := loadSources(ops[i].Sources, nil, folder(file)); err != nil {
			return err
		}
	}
	return s.patch(ops)
}

func (s *session) events() error {
	id := s.canvas
	if id == "" {
		var err error
		if id, err = s.target(); err != nil {
			return err
		}
	}
	s.push = func(f reply) {
		if f.Event == "activity" {
			fmt.Println(string(f.Data))
		}
	}
	if err := s.call("watch", object{"canvas": id}, nil); err != nil {
		return err
	}
	for {
		if err := s.next(); err != nil {
			return fail("failed", "The runtime stopped")
		}
	}
}

func (s *session) snapshot() error {
	pane, err := s.pane()
	if err != nil {
		return err
	}
	if pane == nil {
		return fail("not_rendered", "This tab has no canvas pane. Run rex-canvas show.")
	}
	file, err := filepath.Abs(s.args[0])
	if err != nil {
		return err
	}
	before, _ := os.Stat(file)
	if err := s.call("snapshot", object{"block": pane.Block, "path": file}, nil); err != nil {
		return err
	}
	for deadline := time.Now().Add(6 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if now, err := os.Stat(file); err == nil && (before == nil || now.ModTime().After(before.ModTime())) {
			return show(object{"saved": file, "canvas": pane.Canvas})
		}
	}
	return fail("not_rendered", "The pane didn't produce a picture")
}

func (s *session) export() error {
	id, err := s.target()
	if err != nil {
		return err
	}
	var got struct{ Doc object }
	if err := s.call("get", object{"canvas": id}, &got); err != nil {
		return err
	}
	page := exportHTML(got.Doc)
	if s.args[0] == "-" {
		_, err = os.Stdout.WriteString(page)
		return err
	}
	if err := os.WriteFile(s.args[0], []byte(page), 0o600); err != nil {
		return err
	}
	return show(object{"exported": s.args[0], "canvas": id, "bytes": len(page)})
}

// exportHTML keeps the document and the sources it cites. Selections, drafts,
// the project folder and the agent never leave the runtime.
func exportHTML(doc object) string {
	doc = clone(doc)
	cited := object{}
	sources, _ := doc["sources"].(object)
	walk(list(doc, "components"), "", func(c object, _ string) {
		if text(c, "type") == "source" || text(c, "type") == "html" {
			cited[text(c, "path")] = sources[text(c, "path")]
		}
		for _, key := range itemLists {
			for _, x := range objects(c, key) {
				if ref, ok := x["source"].(object); ok {
					cited[text(ref, "path")] = sources[text(ref, "path")]
				}
			}
		}
	})
	if len(cited) > 0 {
		doc["sources"] = cited
	} else {
		delete(doc, "sources")
	}
	raw := pack(doc) // json.Marshal escapes <, > and &, so this can't end the script.
	return strings.Replace(viewerHTML, "<!--document-->", `<script id="document" type="application/json">`+raw+`</script>`, 1)
}

type step struct {
	Ask       string `json:"ask"`
	Open      object `json:"open,omitempty"`
	Steps     []Op   `json:"steps,omitempty"`
	Highlight *struct{ Component, Item string }
}

type progress struct {
	Dir  string `json:"dir"`
	Step int    `json:"step"`
}

func (s *session) demo() error {
	file := filepath.Join(home(), "demos.json")
	demos := map[string]progress{}
	if raw, err := os.ReadFile(file); err == nil {
		json.Unmarshal(raw, &demos)
	}
	at := progress{Dir: s.arg(0)}
	id := ""
	if at.Dir == "next" {
		var err error
		if id, err = s.target(); err != nil {
			return err
		}
		var ok bool
		if at, ok = demos[id]; !ok {
			return fail("not_found", "%s isn't a demo. Start one with rex-canvas demo.", id)
		}
	} else if at.Dir != "" {
		at.Dir, _ = filepath.Abs(at.Dir)
	}
	steps, err := loadSteps(at.Dir)
	if err != nil {
		return err
	}
	if at.Step >= len(steps) {
		return fail("not_found", "That was the last step. Run rex-canvas demo to start again.")
	}
	next := steps[at.Step]
	fmt.Fprintf(os.Stderr, "Step %d of %d: %s\n", at.Step+1, len(steps), next.Ask)
	if next.Open != nil {
		id = text(next.Open, "id")
		normalize(list(next.Open, "components"))
		s.fresh = true
		err = s.openDoc(next.Open)
	} else if len(next.Steps) > 0 {
		var out opened
		if out, err = s.change(id, next.Steps); err == nil {
			err = show(out)
		}
	}
	if err != nil {
		return err
	}
	if h := next.Highlight; h != nil {
		if err := s.call("highlight", object{"canvas": id, "component": h.Component, "item": h.Item}, nil); err != nil {
			return err
		}
	}
	at.Step++
	demos[id] = at
	return os.WriteFile(file, []byte(pack(demos)), 0o600)
}

func loadSteps(dir string) ([]step, error) {
	var files fs.FS = os.DirFS(dir)
	if dir == "" {
		files, _ = fs.Sub(examples, "examples/transcription")
	}
	names, err := fs.Glob(files, "[0-9]*.json")
	if err != nil || len(names) == 0 {
		return nil, fail("not_found", "%s has no steps named like 1-open.json", dir)
	}
	sort.Strings(names)
	var out []step
	for _, name := range names {
		raw, err := fs.ReadFile(files, name)
		if err != nil {
			return nil, err
		}
		var one step
		if err := decode(raw, &one); err != nil {
			return nil, fail("invalid", "%s: %v", path.Base(name), err)
		}
		all := []object{}
		if sources, ok := one.Open["sources"].(object); ok {
			all = append(all, sources)
		}
		for _, op := range one.Steps {
			all = append(all, op.Sources)
		}
		for _, sources := range all {
			if err := loadSources(sources, files, ""); err != nil {
				return nil, err
			}
		}
		out = append(out, one)
	}
	return out, nil
}

// Link is a connection to the runtime.
type Link struct {
	conn    net.Conn
	scanner *bufio.Scanner
	id      int64
	push    func(reply)
	pending *reply
}

type reply struct {
	ID     int64           `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *Failure        `json:"error"`
	Event  string          `json:"event"`
	Data   json.RawMessage `json:"data"`
}

func newLink(conn net.Conn) *Link {
	l := &Link{conn: conn, scanner: bufio.NewScanner(conn)}
	l.scanner.Buffer(make([]byte, 64<<10), maxFrame)
	return l
}

// next reads one frame, handing pushes to push and keeping a reply for call.
func (l *Link) next() error {
	if !l.scanner.Scan() {
		return errors.Join(io.ErrUnexpectedEOF, l.scanner.Err())
	}
	var r reply
	if err := json.Unmarshal(l.scanner.Bytes(), &r); err != nil {
		return err
	}
	if r.Event == "" {
		l.pending = &r
	} else if l.push != nil {
		l.push(r)
	}
	return nil
}

func (l *Link) call(method string, p any, into any) error {
	l.id++
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	line, _ := json.Marshal(Frame{V: protocol, ID: l.id, Method: method, Params: raw})
	if len(line) > maxFrame {
		return fail("invalid", "That's over the %d MB limit", maxFrame>>20)
	}
	if _, err := l.conn.Write(append(line, '\n')); err != nil {
		return err
	}
	for l.pending = nil; l.pending == nil || l.pending.ID != l.id; {
		if err := l.next(); err != nil {
			return err
		}
	}
	if l.pending.Error != nil {
		return l.pending.Error
	}
	if into == nil || len(l.pending.Result) == 0 {
		return nil
	}
	return json.Unmarshal(l.pending.Result, into)
}

func executable() (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(self)
}

func buildID() string {
	self, err := executable()
	if err != nil {
		return version
	}
	info, err := os.Stat(self)
	if err != nil {
		return version
	}
	return fmt.Sprintf("%s-%x-%x", version, info.ModTime().UnixNano(), info.Size())
}

// connect reaches the runtime, starting it or replacing an older build.
func connect() (*Link, error) {
	for range 3 {
		if conn, err := net.Dial("unix", socketPath()); err == nil {
			link := newLink(conn)
			var hello struct{ Build string }
			if err := link.call("hello", nil, &hello); err == nil {
				if hello.Build == buildID() {
					return link, nil
				}
				link.call("shutdown", nil, nil)
			}
			conn.Close()
			time.Sleep(80 * time.Millisecond)
		}
		if err := launch(); err != nil {
			return nil, err
		}
	}
	return nil, fail("failed", "The runtime didn't start. See %s", filepath.Join(home(), "runtime.log"))
}

var launched bool

func launch() error {
	launched = true
	if err := os.MkdirAll(home(), 0o700); err != nil {
		return err
	}
	self, err := executable()
	if err != nil {
		return err
	}
	log, err := os.OpenFile(filepath.Join(home(), "runtime.log"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer log.Close()
	cmd := exec.Command(self, "serve")
	cmd.Dir = "/"
	cmd.Stdout, cmd.Stderr = log, log
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	for range 100 {
		if conn, err := net.Dial("unix", socketPath()); err == nil {
			conn.Close()
			return nil
		}
		time.Sleep(30 * time.Millisecond)
	}
	return nil
}
