package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

func (s *session) ask() error {
	questions := []question{{Prompt: s.arg(0), Choices: s.args[1:]}}
	if s.arg(0) == "-" {
		if len(s.args) != 1 {
			return fail("usage", "Use ask - with a JSON array on stdin")
		}
		raw, err := io.ReadAll(io.LimitReader(os.Stdin, (1<<20)+1))
		if err != nil {
			return err
		}
		if len(raw) > 1<<20 {
			return fail("invalid", "Questions exceed 1 MiB")
		}
		d := json.NewDecoder(bytes.NewReader(raw))
		d.DisallowUnknownFields()
		questions = nil
		if err := d.Decode(&questions); err != nil || d.Decode(new(any)) != io.EOF {
			return fail("invalid", "Expected a JSON array of questions with prompt and optional choices")
		}
	}
	return s.interact(interaction{Kind: "ask", Questions: questions})
}

func (s *session) review() error {
	input := os.Stdin
	if s.arg(0) != "-" {
		file, err := os.Open(s.arg(0))
		if err != nil {
			return err
		}
		defer file.Close()
		input = file
	}
	raw, err := io.ReadAll(io.LimitReader(input, (256<<10)+1))
	if err != nil {
		return err
	}
	if len(raw) > 256<<10 {
		return fail("invalid", "Review exceeds 256 KiB")
	}
	if !utf8.Valid(raw) || bytes.ContainsRune(raw, 0) {
		return fail("invalid", "Review needs UTF-8 text")
	}
	title := s.arg(1)
	if title == "" {
		title = filepath.Base(s.arg(0))
		if title == "-" {
			title = "Review changes"
		}
	}
	return s.interact(interaction{Kind: "review", Title: title, Body: strings.TrimSuffix(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")})
}

// Explicit IDs also work for an external caller without a Rex terminal, but
// only when exactly one pane is displaying that canvas.
func (s *session) requestPane() (*Pane, error) {
	if s.canvas != "" {
		var panes []Pane
		if err := s.call("panes", nil, &panes); err != nil {
			return nil, err
		}
		var found *Pane
		for _, p := range panes {
			if p.Canvas != s.canvas {
				continue
			}
			if found != nil {
				return nil, fail("refused", "Multiple panes show %s. Run in the target tab without --canvas.", s.canvas)
			}
			found = &p
		}
		if found == nil {
			return nil, fail("not_rendered", "No pane shows %s", s.canvas)
		}
		return found, nil
	}
	pane, err := s.pane()
	if err != nil || pane != nil {
		return pane, err
	}
	if s.origin.Block == "" {
		return nil, fail("no_rex", "Run inside Rex or specify --canvas for an open pane")
	}
	var out opened
	doc := object{"title": "Agent requests", "components": []object{{"type": "markdown", "id": "ready", "text": "Questions, reviews and running commands appear here. Responses go directly to the requesting command."}}}
	if err := s.call("open", object{"doc": doc, "new": true, "origin": s.origin, "project": s.project}, &out); err != nil {
		return nil, err
	}
	if err := s.present(&out); err != nil {
		return nil, err
	}
	return &Pane{Block: out.Pane, Canvas: out.Canvas}, nil
}

func (s *session) beginRequest(r interaction) (string, error) {
	r.Caller = filepath.Base(s.project)
	if agent := s.origin.Agent; agent != nil {
		r.Caller = agent.Name + " · " + r.Caller
	}
	if err := r.validate(); err != nil {
		return "", err
	}
	pane, err := s.requestPane()
	if err != nil {
		return "", err
	}
	var out struct{ ID string }
	err = s.call("request", object{"canvas": pane.Canvas, "block": pane.Block, "request": r}, &out)
	return out.ID, err
}

func (s *session) interact(r interaction) error {
	var a answer
	s.push = func(f reply) {
		if f.Event == "response" {
			json.Unmarshal(f.Data, &a)
		}
	}
	id, err := s.beginRequest(r)
	if err != nil {
		return err
	}
	for a.ID != id {
		if err := s.next(); err != nil {
			return err
		}
	}
	if err := show(a); err != nil {
		return err
	}
	if a.Status != "approved" && a.Status != "answered" {
		return fail("declined", "Request %s", a.Status)
	}
	return nil
}

// Keep a bounded tail even for commands that never print a newline.
type logTail struct {
	mu   sync.Mutex
	data []byte
}

func (t *logTail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	const limit = 16 << 10
	n := len(p)
	if n >= limit {
		t.data = append(t.data[:0], p[n-limit:]...)
	} else {
		if skip := len(t.data) + n - limit; skip > 0 {
			t.data = t.data[skip:]
		}
		t.data = append(t.data, p...)
	}
	return n, nil
}

func (t *logTail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.ToValidUTF8(string(t.data), "�")
}

// Only the invoking CLI starts a process. Neither the viewer nor the
// background runtime can supply or modify the executable or its arguments.
func (s *session) runCommand() error {
	args, _ := json.Marshal(s.args)
	id, err := s.beginRequest(interaction{Kind: "run", Title: s.arg(0), Body: string(args)})
	if err != nil {
		return err
	}
	var tail logTail
	cmd := exec.Command(s.arg(0), s.args[1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Stdout, cmd.Stderr = &tail, &tail
	cmd.WaitDelay = time.Second
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGHUP, syscall.SIGTERM, os.Interrupt)
	defer signal.Stop(signals)
	if err := cmd.Start(); err != nil {
		s.call("progress", object{"id": id, "text": err.Error(), "status": "failed"}, nil)
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	tick := time.NewTicker(150 * time.Millisecond)
	defer tick.Stop()
	status := ""
	for {
		select {
		case err = <-done:
			status = "completed"
			if err != nil {
				status = "failed"
			}
		case <-signals:
			status = "cancelled"
		case <-tick.C:
		}
		var result struct{ Active bool }
		var callErr error
		if status != "cancelled" {
			s.conn.SetDeadline(time.Now().Add(4 * time.Second))
			callErr = s.call("progress", object{"id": id, "text": tail.String(), "status": status}, &result)
		}
		if !result.Active || callErr != nil {
			if status == "" || status == "cancelled" {
				syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				<-done
			}
			if callErr != nil {
				return callErr
			}
			status = "cancelled"
		}
		if status == "" {
			continue
		}
		if e := show(object{"id": id, "status": status, "exitCode": cmd.ProcessState.ExitCode(), "log": tail.String()}); e != nil {
			return e
		}
		if status == "cancelled" {
			return fail("declined", "Command cancelled")
		}
		return err
	}
}

func secret(o options) error {
	if len(o.args) != 3 || o.arg(0) != "sentry" {
		return fail("usage", "Usage: rex-canvas secret sentry ORG PROJECT")
	}
	self, err := executable()
	if err != nil {
		return err
	}
	// Keep the prompt tied to the caller's process lifetime and exit code.
	host := filepath.Join(filepath.Dir(self), "rex-canvas-host")
	return syscall.Exec(host, append([]string{host}, o.args...), os.Environ())
}
