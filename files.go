package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"unicode/utf8"
)

const maxSource = 2 << 20

func hash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}

// bind records which files a document's pages came from, and forgets files it
// no longer shows. Only pages are followed. Other sources stay as they were
// cited, because line numbers elsewhere in the document point into them.
func (c *Canvas) bind(doc object, files map[string]string) {
	sources, _ := doc["sources"].(object)
	next := map[string]File{}
	walk(list(doc, "components"), "", func(x object, _ string) {
		if text(x, "type") != "html" {
			return
		}
		name := text(x, "path")
		if path, ok := files[name]; ok {
			src, _ := sources[name].(object)
			next[name] = File{Path: path, Seen: hash(text(src, "text"))}
		} else if old, ok := c.Files[name]; ok {
			next[name] = old
		}
	})
	c.Files = next
}

// follow picks up saved pages for every canvas that's in a pane.
func (s *Server) follow() {
	s.mu.Lock()
	defer s.mu.Unlock()
	done := map[string]bool{}
	for pane := range s.clients {
		if pane.role != "pane" || done[pane.canvas] {
			continue
		}
		done[pane.canvas] = true
		files, err := s.store.files(pane.canvas)
		if err != nil || len(files) == 0 {
			continue
		}
		moved := false
		for name, f := range files {
			key := pane.canvas + "\x00" + name
			now := stamp(f.Path)
			was, known := s.stats[key]
			s.stats[key] = now
			// Wait until the file stops changing, so a half-written page never shows.
			if known && was == now && s.stats[key+"\x00read"] != now {
				moved = true
			}
		}
		if moved {
			if c, err := s.store.get(pane.canvas); err == nil {
				s.sync(c, true)
			}
		}
	}
}

func stamp(path string) string {
	info, err := os.Stat(path)
	if err != nil {
		return "missing"
	}
	return fmt.Sprint(info.Size(), info.ModTime().UnixNano())
}

// sync takes changed files into the document as one new version. A missing or
// empty file changes nothing, since editors briefly leave both while saving.
func (s *Server) sync(c *Canvas, settled bool) error {
	sources := object{}
	var names string
	dirty := false
	for name, f := range c.Files {
		now := stamp(f.Path)
		raw, err := os.ReadFile(f.Path)
		body := string(raw)
		if settled {
			s.stats[c.ID+"\x00"+name+"\x00read"] = now
		}
		problem := ""
		switch {
		case err != nil:
			problem = "The file is gone, so the canvas shows its last version."
		case len(raw) == 0:
			continue
		case len(raw) > maxSource || !utf8.Valid(raw):
			problem = "The file isn't UTF-8 text under 2 MB, so the canvas shows its last version."
		case hash(body) != f.Seen:
			f.Seen = hash(body)
			sources[name] = object{"text": body}
			names += " " + name
		}
		if f != c.Files[name] || problem != f.Problem {
			f.Problem = problem
			c.Files[name] = f
			dirty = true
		}
	}
	if len(sources) > 0 {
		next, err := apply(c.Doc, []Op{{Sources: sources}})
		if err == nil {
			_, err = s.commit(c, next, "save"+names)
			return err
		}
		for name := range sources {
			f := c.Files[name]
			f.Problem = err.Error()
			c.Files[name] = f
		}
	}
	if dirty {
		return s.store.saveFiles(c)
	}
	return nil
}
