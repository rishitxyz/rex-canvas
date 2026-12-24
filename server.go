package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const protocol = 1
const maxFrame = 16 << 20

// Frame is one line of the protocol. Requests carry Method, replies carry
// Result or Error with the same ID, and pushes carry Event.
type Frame struct {
	V      int             `json:"v"`
	ID     int64           `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result any             `json:"result,omitempty"`
	Error  *Failure        `json:"error,omitempty"`
	Event  string          `json:"event,omitempty"`
	Data   any             `json:"data,omitempty"`
}

type client struct {
	conn     net.Conn
	out      chan []byte
	role     string // agent or pane
	block    string
	window   string
	canvas   string
	watching bool
	status   paneStatus
}

type paneStatus struct {
	Revision int      `json:"revision"`
	Problems []string `json:"problems,omitempty"`
	Visible  bool     `json:"visible"`
	Width    int      `json:"width"`
	Height   int      `json:"height"`
}

type Pane struct {
	Block  string `json:"block"`
	Window string `json:"window,omitempty"`
	Canvas string `json:"canvas"`
	paneStatus
}

func (c *client) send(f Frame) {
	f.V = protocol
	raw, err := json.Marshal(f)
	if err != nil {
		log.Print(err)
		return
	}
	select {
	case c.out <- append(raw, '\n'):
	default:
		// A reader this far behind would only see stale state. It can reconnect.
		c.conn.Close()
	}
}

type Server struct {
	requests []*pendingRequest
	mu       sync.Mutex
	store    *Store
	clients  map[*client]bool
	viewer   string
	build    string
	seq      int64
	stop     func()
	idle     time.Time
	stats    map[string]string // How each followed file looked last time, by canvas and name.
}

func home() string {
	if dir := os.Getenv("REX_CANVAS_HOME"); dir != "" {
		return dir
	}
	dir, _ := os.UserHomeDir()
	return filepath.Join(dir, "Library/Application Support/rex-canvas")
}

func socketPath() string { return filepath.Join(home(), "canvas.sock") }

func serve() error {
	syscall.Umask(0o077)
	if err := os.MkdirAll(home(), 0o700); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(home(), "lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	// The one that loses this race leaves the other to serve.
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return nil
	}
	store, err := openStore(home())
	if err != nil {
		return err
	}
	defer store.db.Close()
	os.Remove(socketPath())
	listener, err := net.Listen("unix", socketPath())
	if err != nil {
		return err
	}
	signal.Ignore(syscall.SIGHUP)
	s := &Server{store: store, clients: map[*client]bool{}, viewer: viewerHTML, build: buildID(), idle: time.Now(), stats: map[string]string{}}
	s.stop = sync.OnceFunc(func() { listener.Close() })
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	go func() { <-signals; s.stop() }()
	go s.quitWhenIdle(30 * time.Minute)
	go func() {
		for range time.Tick(200 * time.Millisecond) {
			s.follow()
		}
	}()
	for {
		conn, err := listener.Accept()
		if errors.Is(err, net.ErrClosed) {
			return nil
		}
		if err != nil {
			return err
		}
		if !sameUser(conn) {
			conn.Close()
			continue
		}
		go s.talk(conn)
	}
}

func sameUser(conn net.Conn) bool {
	raw, err := conn.(*net.UnixConn).SyscallConn()
	if err != nil {
		return false
	}
	ok := false
	raw.Control(func(fd uintptr) {
		cred, err := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		ok = err == nil && int(cred.Uid) == os.Getuid()
	})
	return ok
}

func (s *Server) quitWhenIdle(limit time.Duration) {
	for range time.Tick(time.Minute) {
		s.mu.Lock()
		if len(s.clients) > 0 {
			s.idle = time.Now()
		}
		done := time.Since(s.idle) > limit
		s.mu.Unlock()
		if done {
			s.stop()
			return
		}
	}
}

func (s *Server) talk(conn net.Conn) {
	c := &client{conn: conn, out: make(chan []byte, 256), role: "agent"}
	s.mu.Lock()
	s.clients[c] = true
	s.mu.Unlock()
	written := make(chan struct{})
	go func() {
		defer close(written)
		for line := range c.out {
			if _, err := conn.Write(line); err != nil {
				conn.Close()
			}
		}
	}()
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 64<<10), maxFrame)
	for scanner.Scan() {
		var f Frame
		if err := json.Unmarshal(scanner.Bytes(), &f); err != nil || f.V != protocol {
			c.send(Frame{ID: f.ID, Error: fail("protocol", "Expected protocol version %d", protocol)})
			break
		}
		result, err := s.handle(c, f)
		reply := Frame{ID: f.ID, Result: result}
		if err != nil {
			var failure *Failure
			if !errors.As(err, &failure) {
				failure = fail("internal", "%v", err)
			}
			reply.Result, reply.Error = nil, failure
		}
		if f.ID != 0 {
			s.mu.Lock()
			if s.clients[c] {
				c.send(reply)
			}
			s.mu.Unlock()
		}
	}
	s.mu.Lock()
	delete(s.clients, c)
	s.cancelRequests(c)
	s.idle = time.Now()
	close(c.out)
	s.mu.Unlock()
	<-written
	conn.Close()
}

type params struct {
	answer
	Request   interaction       `json:"request"`
	Role      string            `json:"role"`
	Block     string            `json:"block"`
	Window    string            `json:"window"`
	Canvas    string            `json:"canvas"`
	Project   string            `json:"project"`
	Origin    *Origin           `json:"origin"`
	Doc       object            `json:"doc"`
	Files     map[string]string `json:"files"`
	Fresh     bool              `json:"fresh"`
	New       bool              `json:"new"`
	Base      int               `json:"base"`
	Ops       []Op              `json:"ops"`
	Action    string            `json:"action"`
	Component string            `json:"component"`
	Item      string            `json:"item"`
	Value     float64           `json:"value"`
	Revision  int               `json:"revision"`
	Other     int               `json:"other"`
	Patch     object            `json:"patch"`
	Problems  []string          `json:"problems"`
	Visible   bool              `json:"visible"`
	Width     int               `json:"width"`
	Height    int               `json:"height"`
	Path      string            `json:"path"`
	Mode      string            `json:"mode"`
	Text      string            `json:"text"`
}

// A pane shows a page, so it may only report what the user did there.
var paneMethods = []string{"hello", "attach", "ui", "rendered", "status", "deliver", "respond"}
var agentMethods = []string{"request", "progress", "hello", "open", "panes", "show", "resolve", "state", "get", "patch", "set", "highlight",
	"list", "history", "diff", "restore", "delete", "watch", "snapshot", "shutdown"}

func (s *Server) handle(c *client, f Frame) (any, error) {
	var p params
	if len(f.Params) > 0 {
		if err := json.Unmarshal(f.Params, &p); err != nil {
			return nil, fail("protocol", "Bad parameters for %s: %v", f.Method, err)
		}
	}
	allowed := agentMethods
	if c.role == "pane" {
		allowed = paneMethods
	}
	if !slices.Contains(allowed, f.Method) {
		return nil, fail("protocol", "%q isn't a method for %s", f.Method, c.role)
	}
	if f.Method == "deliver" {
		s.mu.Lock()
		canvas, err := s.store.get(c.canvas)
		s.mu.Unlock()
		if err != nil {
			return nil, err
		}
		if p.Canvas != c.canvas {
			return nil, fail("refused", "The pane is showing another canvas now")
		}
		// Rex can be slow, so nothing else waits for it.
		if err := deliver(canvas.Origin, p.Mode, p.Text); err != nil {
			return nil, err
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		s.emit(canvas, "reply", object{"mode": p.Mode})
		return object{"delivered": true}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	switch f.Method {
	case "request":
		return s.begin(c, p)
	case "respond":
		return s.respond(c, p.answer)
	case "progress":
		return s.progress(c, p)
	case "hello":
		if p.Role == "pane" {
			s.cancelRequests(c)
			c.role, c.block, c.window, c.canvas = "pane", p.Block, p.Window, p.Canvas
			return object{"build": s.build, "viewer": s.viewer}, nil
		}
		return object{"build": s.build, "protocol": protocol}, nil
	case "attach":
		if err := s.push(c, nil, nil); err != nil {
			return nil, err
		}
		for _, r := range s.requests {
			if r.pane == c {
				r.send()
			}
		}
		return nil, nil
	case "status":
		c.status.Visible, c.status.Width, c.status.Height = p.Visible, p.Width, p.Height
		return nil, nil
	case "rendered":
		if p.Canvas == c.canvas {
			c.status.Revision, c.status.Problems = p.Revision, p.Problems
			if canvas, err := s.store.get(c.canvas); err == nil {
				s.emit(canvas, "rendered", object{"block": c.block, "problems": p.Problems})
			}
		}
		return nil, nil
	case "ui":
		return nil, s.userDid(c, p)
	case "panes":
		return s.panes(), nil
	case "resolve":
		return object{"canvas": s.store.latest(p.Window, p.Project)}, nil
	case "open":
		return s.open(p)
	case "show":
		for pane := range s.clients {
			if pane.role == "pane" && pane.block == p.Block {
				if _, err := s.store.get(p.Canvas); err != nil {
					return nil, err
				}
				if pane.canvas != p.Canvas {
					s.cancelRequests(pane)
				}
				pane.canvas, pane.window, pane.status.Revision = p.Canvas, p.Window, 0
				return object{"shown": true}, s.push(pane, nil, nil)
			}
		}
		return object{"shown": false}, nil
	case "list":
		all, err := s.store.all()
		out := []object{}
		for _, canvas := range all {
			var blocks []string
			for _, pane := range s.panes() {
				if pane.Canvas == canvas.ID {
					blocks = append(blocks, pane.Block)
				}
			}
			out = append(out, object{"canvas": canvas.ID, "title": canvas.Doc["title"], "revision": canvas.Revision,
				"project": canvas.Project, "updated": canvas.Updated.Format(time.RFC3339), "panes": blocks})
		}
		return out, err
	case "shutdown":
		go func() { time.Sleep(20 * time.Millisecond); s.stop() }()
		return object{"stopping": true}, nil
	case "snapshot":
		for pane := range s.clients {
			if pane.role == "pane" && pane.block == p.Block {
				pane.send(Frame{Event: "snapshot", Data: object{"path": p.Path}})
				return object{"asked": true}, nil
			}
		}
		return nil, fail("not_rendered", "That pane isn't connected")
	case "watch":
		c.watching, c.canvas = true, p.Canvas
		return object{"watching": p.Canvas}, nil
	}

	canvas, err := s.store.get(p.Canvas)
	if err != nil {
		return nil, err
	}
	// An agent that just saved a page expects to see that version here.
	if len(canvas.Files) > 0 && slices.Contains([]string{"state", "get", "patch"}, f.Method) {
		if err := s.sync(canvas, false); err != nil {
			return nil, err
		}
	}
	switch f.Method {
	case "state":
		return s.state(canvas), nil
	case "get":
		if p.Component == "" {
			return object{"canvas": canvas.ID, "revision": canvas.Revision, "doc": canvas.Doc}, nil
		}
		found := component(canvas.Doc, p.Component)
		if found == nil {
			return nil, unknownComponent(canvas.Doc, p.Component)
		}
		return object{"canvas": canvas.ID, "revision": canvas.Revision, "component": found}, nil
	case "patch":
		if err := s.fresh(canvas, p.Base); err != nil {
			return nil, err
		}
		next, err := apply(canvas.Doc, p.Ops)
		if err != nil {
			return nil, err
		}
		s.adopt(canvas, p.Origin)
		canvas.bind(next, p.Files)
		return s.commit(canvas, next, p.Action)
	case "restore":
		doc, err := s.store.version(canvas.ID, p.Revision)
		if err != nil {
			return nil, err
		}
		return s.commit(canvas, doc, fmt.Sprintf("restore v%d", p.Revision))
	case "history":
		return s.store.versions(canvas.ID)
	case "diff":
		before, err := s.store.version(canvas.ID, p.Revision)
		if err != nil {
			return nil, err
		}
		after, err := s.store.version(canvas.ID, p.Other)
		if err != nil {
			return nil, err
		}
		out := []object{}
		for _, id := range changed(before, after) {
			out = append(out, object{"component": id, "before": component(before, id), "after": component(after, id)})
		}
		return out, nil
	case "set":
		input := component(canvas.Doc, p.Component)
		if input == nil || text(input, "type") != "slider" {
			return nil, fail("not_found", "%q isn't a slider in this canvas", p.Component)
		}
		if lo, hi := input["min"].(float64), input["max"].(float64); p.Value < lo || p.Value > hi {
			return nil, fail("invalid", "%s goes from %v to %v", p.Component, lo, hi)
		}
		return s.agentDid(canvas, object{"inputs": object{p.Component: p.Value}})
	case "highlight":
		target := component(canvas.Doc, p.Component)
		if target == nil {
			return nil, unknownComponent(canvas.Doc, p.Component)
		}
		if p.Item != "" && !hasItem(canvas.Doc, target, p.Item) {
			return nil, fail("not_found", "%s has no item %q. Run rex-canvas get %s to see its items.", p.Component, p.Item, p.Component)
		}
		s.seq++
		patch := object{"highlight": object{"component": p.Component, "item": p.Item, "nonce": float64(time.Now().UnixNano() / 1e6)}}
		if tabs := tabsAround(list(canvas.Doc, "components"), p.Component); len(tabs) > 0 {
			patch["tabs"] = tabs
		}
		if text(target, "type") == "source" && p.Item != "" {
			ref, _ := parseSource(p.Item)
			patch["code"] = object{p.Component: ref}
		}
		return s.agentDid(canvas, patch)
	case "delete":
		for pane := range s.clients {
			if pane.role == "pane" && pane.canvas == canvas.ID {
				return nil, fail("refused", "%s is open in %s. Close it first.", canvas.ID, pane.block)
			}
		}
		return object{"deleted": canvas.ID}, s.store.delete(canvas.ID)
	}
	return nil, fail("protocol", "Unhandled method %s", f.Method)
}

func (s *Server) panes() []Pane {
	out := []Pane{}
	for c := range s.clients {
		if c.role == "pane" {
			out = append(out, Pane{c.block, c.window, c.canvas, c.status})
		}
	}
	return out
}

func (s *Server) open(p params) (any, error) {
	if err := validate(p.Doc); err != nil {
		return nil, err
	}
	id := text(p.Doc, "id")
	named := id != ""
	if !named {
		id = slug(text(p.Doc, "title"))
	}
	base := id
	for n := 2; ; n++ {
		existing, err := s.store.get(id)
		var failure *Failure
		if errors.As(err, &failure) {
			break
		}
		if err != nil {
			return nil, err
		}
		// The same document reopened is the same canvas. A title that another
		// project already uses gets a canvas of its own.
		if !p.New && (named || existing.Project == p.Project) {
			existing.Project = p.Project
			if p.Origin != nil {
				existing.Origin = *p.Origin
			}
			if p.Fresh {
				existing.UI = object{}
			}
			existing.Files = nil
			existing.bind(p.Doc, p.Files)
			result, err := s.commit(existing, p.Doc, "open")
			if err == nil && p.Fresh {
				err = s.pushAll(existing, nil, nil)
			}
			return result, err
		}
		id = fmt.Sprintf("%s-%d", base, n)
	}
	canvas := &Canvas{ID: id, Project: p.Project, UI: object{}, Doc: object{}}
	if p.Origin != nil {
		canvas.Origin = *p.Origin
	}
	canvas.bind(p.Doc, p.Files)
	return s.commit(canvas, p.Doc, "open")
}

// adopt follows an agent that restarted in the same terminal. Another
// terminal can change a canvas but never becomes the one replies go to.
func (s *Server) adopt(c *Canvas, o *Origin) {
	if o != nil && o.Block != "" && o.Block == c.Origin.Block {
		c.Origin = *o
	}
}

func (s *Server) fresh(c *Canvas, base int) error {
	if base == 0 || base == c.Revision {
		return nil
	}
	then, err := s.store.version(c.ID, base)
	if err != nil {
		return err
	}
	// Saving a page doesn't make a change to the canvas around it out of date.
	if versions, err := s.store.versions(c.ID); err != nil {
		return err
	} else if !slices.ContainsFunc(versions, func(v Version) bool { return v.Revision > base && !strings.HasPrefix(v.Action, "save ") }) {
		return nil
	}
	since := changed(then, c.Doc)
	return &Failure{Code: "stale_revision", Data: object{"current": c.Revision, "base": base, "changed": since},
		Message: fmt.Sprintf("%s is at v%d and this change was written for v%d. Changed since then: %v. "+
			"Read them with rex-canvas get, then retry with --base %d.", c.ID, c.Revision, base, since, c.Revision)}
}

// commit is the only way a document changes.
func (s *Server) commit(c *Canvas, doc object, action string) (any, error) {
	what := changed(c.Doc, doc)
	same := pack(c.Doc) == pack(doc)
	result := func() object { return object{"canvas": c.ID, "revision": c.Revision, "changed": what} }
	if same {
		if err := s.store.save(c, nil); err != nil {
			return nil, err
		}
		return result(), s.pushAll(c, nil, []string{})
	}
	c.Doc = doc
	c.Revision++
	patch := reconcile(c.UI, doc, c.Revision)
	c.UI = mergeUI(c.UI, clone(patch))
	if err := s.store.save(c, &Version{Action: action, Changed: what}); err != nil {
		return nil, err
	}
	s.emit(c, "revision", object{"action": action, "changed": what})
	return result(), s.pushAll(c, patch, what)
}

func (s *Server) pushAll(c *Canvas, patch object, what []string) error {
	for pane := range s.clients {
		if pane.role == "pane" && pane.canvas == c.ID {
			if err := s.push(pane, patch, what); err != nil {
				return err
			}
		}
	}
	return nil
}

// push sends a whole document. A nil change means the pane is starting afresh.
func (s *Server) push(pane *client, patch object, what []string) error {
	c, err := s.store.get(pane.canvas)
	if err != nil {
		return err
	}
	agent := ""
	if c.Origin.Agent != nil {
		agent = c.Origin.Agent.Name
	}
	pane.send(Frame{Event: "document", Data: object{"canvas": c.ID, "revision": c.Revision, "doc": c.Doc, "ui": c.UI,
		"patch": patch, "changed": what, "agent": agent, "attached": what == nil}})
	return nil
}

// agentDid changes what the user sees without changing the document.
func (s *Server) agentDid(c *Canvas, patch object) (any, error) {
	c.UI = mergeUI(c.UI, clone(patch))
	if err := s.store.saveUI(c); err != nil {
		return nil, err
	}
	for pane := range s.clients {
		if pane.role == "pane" && pane.canvas == c.ID {
			pane.send(Frame{Event: "ui", Data: object{"canvas": c.ID, "patch": patch}})
		}
	}
	return object{"canvas": c.ID, "revision": c.Revision}, nil
}

var uiKeys = []string{"selection", "lost", "tabs", "inputs", "views", "code", "open", "draft", "scroll", "notes", "edits", "picking", "sizes"}

func (s *Server) userDid(from *client, p params) error {
	if p.Canvas != from.canvas {
		return nil // Sent just before the pane switched canvases.
	}
	c, err := s.store.get(p.Canvas)
	if err != nil {
		return err
	}
	for key := range p.Patch {
		if !slices.Contains(uiKeys, key) {
			return fail("protocol", "%q isn't part of the interface state", key)
		}
	}
	if p.Patch["selection"] != nil {
		delete(c.UI, "selection") // A new one replaces it, and keeps nothing about the last thing.
	}
	c.UI = mergeUI(c.UI, clone(p.Patch))
	// The pane may not know yet that a component is gone.
	c.UI = mergeUI(c.UI, reconcile(c.UI, c.Doc, c.Revision))
	if err := s.store.saveUI(c); err != nil {
		return err
	}
	for pane := range s.clients {
		if pane != from && pane.role == "pane" && pane.canvas == c.ID {
			pane.send(Frame{Event: "ui", Data: object{"canvas": c.ID, "patch": p.Patch}})
		}
	}
	if _, ok := p.Patch["selection"]; ok {
		s.emit(c, "selection", object{"selection": selection(c)})
	}
	if inputs, ok := p.Patch["inputs"]; ok {
		s.emit(c, "input", object{"inputs": inputs})
	}
	if _, ok := p.Patch["notes"]; ok {
		s.emit(c, "notes", object{"notes": notes(c)})
	}
	if _, ok := p.Patch["edits"]; ok {
		s.emit(c, "adjustments", object{"adjustments": adjustments(c)})
	}
	if tabs, ok := p.Patch["tabs"]; ok {
		s.emit(c, "tab", object{"tabs": tabs})
	}
	return nil
}

func (s *Server) emit(c *Canvas, kind string, data object) {
	s.seq++
	data["seq"], data["type"], data["canvas"], data["revision"] = s.seq, kind, c.ID, c.Revision
	for w := range s.clients {
		if w.watching && (w.canvas == "" || w.canvas == c.ID) {
			w.send(Frame{Event: "activity", Data: data})
		}
	}
}

// selection adds what the document knows, so "this node" needs no second lookup.
func selection(c *Canvas) any {
	sel, ok := c.UI["selection"].(object)
	if !ok {
		return nil
	}
	out := clone(sel)
	found := component(c.Doc, text(sel, "component"))
	out["type"] = found["type"]
	if text(found, "type") == "html" {
		return element(out)
	}
	item := text(sel, "item")
	for _, key := range itemLists {
		for _, x := range objects(found, key) {
			if text(x, "id") == item {
				for _, field := range []string{"label", "kind", "text", "source", "from", "to"} {
					if v, ok := x[field]; ok {
						out[field] = v
					}
				}
			}
		}
	}
	if text(found, "type") == "table" {
		var row int
		fmt.Sscan(item, &row)
		values := object{}
		for i, v := range list(found, "rows")[row-1].([]any) {
			values[fmt.Sprint(list(found, "columns")[i])] = v
		}
		out["row"], out["values"] = row, values
	}
	var links []any
	for _, e := range objects(found, "edges") {
		if text(e, "from") == item || text(e, "to") == item {
			links = append(links, e["id"])
		}
	}
	if links != nil {
		out["edges"] = links
	}
	return out
}

// element flattens what a page reported and drops what only the pane needs.
func element(o object) object {
	data, _ := o["data"].(object)
	delete(o, "data")
	for k, v := range data {
		if k != "ref" && k != "path" {
			o[k] = v
		}
	}
	return o
}

// notes lists what the user wrote on parts of the canvas, oldest first.
func notes(c *Canvas) []object {
	all, _ := c.UI["notes"].(object)
	ids := slices.Sorted(maps.Keys(all))
	var out []object
	for _, id := range ids {
		if n, ok := all[id].(object); ok && text(n, "text") != "" {
			// The element has text of its own, so what the user wrote is the note.
			one := clone(n)
			delete(one, "text")
			one = element(one)
			one["note"] = n["text"]
			out = append(out, one)
		}
	}
	return out
}

// adjustments lists what the user changed by hand in a page. The file doesn't
// have these changes yet.
func adjustments(c *Canvas) []object {
	all, _ := c.UI["edits"].(object)
	var out []object
	for _, id := range slices.Sorted(maps.Keys(all)) {
		items, _ := all[id].(object)
		for _, item := range slices.Sorted(maps.Keys(items)) {
			if e, ok := items[item].(object); ok {
				one := element(clone(e))
				one["component"], one["item"] = id, item
				delete(one, "styles")
				out = append(out, one)
			}
		}
	}
	return out
}

func (s *Server) state(c *Canvas) object {
	outline := []object{}
	inputs := object{}
	active := object{}
	walk(list(c.Doc, "components"), "", func(x object, _ string) {
		entry := object{"id": x["id"], "type": x["type"]}
		if t := text(x, "title"); t != "" {
			entry["title"] = t
		}
		outline = append(outline, entry)
		switch text(x, "type") {
		case "slider":
			inputs[text(x, "id")] = x["value"]
		case "tabs":
			active[text(x, "id")] = objects(x, "tabs")[0]["id"]
		}
	})
	for key, into := range map[string]object{"inputs": inputs, "tabs": active} {
		if m, ok := c.UI[key].(object); ok {
			for k, v := range m {
				into[k] = v
			}
		}
	}
	out := object{"canvas": c.ID, "title": c.Doc["title"], "revision": c.Revision, "project": c.Project,
		"selection": selection(c), "tabs": active, "inputs": inputs, "components": outline}
	for _, key := range []string{"lost", "highlight", "code"} {
		if v, ok := c.UI[key]; ok {
			out[key] = v
		}
	}
	if all := notes(c); len(all) > 0 {
		out["notes"] = all
	}
	if all := adjustments(c); len(all) > 0 {
		out["adjustments"] = all
	}
	if len(c.Files) > 0 {
		out["files"] = c.Files
	}
	if d, ok := c.UI["draft"].(object); ok && text(d, "text") != "" {
		out["unsentDraft"] = true
	}
	panes := []Pane{}
	for _, pane := range s.panes() {
		if pane.Canvas == c.ID {
			panes = append(panes, pane)
		}
	}
	out["panes"] = panes
	return out
}
