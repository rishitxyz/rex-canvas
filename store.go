package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Origin is the terminal and agent a canvas belongs to. Replies go only here.
type Origin struct {
	Rex     string   `json:"rex,omitempty"`
	Server  string   `json:"server,omitempty"`
	Session string   `json:"session,omitempty"`
	Window  string   `json:"window,omitempty"`
	Block   string   `json:"block,omitempty"`
	Agent   *Process `json:"agent,omitempty"`
}

type Process struct {
	PID  int    `json:"pid"`
	Name string `json:"name"`
	Path string `json:"path"`
}

type Canvas struct {
	ID       string
	Project  string
	Revision int
	Doc      object
	UI       object
	Origin   Origin
	Files    map[string]File
	Updated  time.Time
}

// File is where a page came from. It stays out of the document, so exports
// don't carry local paths. Seen is a hash of the contents last taken from it.
type File struct {
	Path    string `json:"path"`
	Seen    string `json:"seen"`
	Problem string `json:"problem,omitempty"`
}

type Version struct {
	Revision int      `json:"revision"`
	At       string   `json:"at"`
	Action   string   `json:"action"`
	Changed  []string `json:"changed"`
}

type Store struct{ db *sql.DB }

func openStore(dir string) (*Store, error) {
	db, err := sql.Open("sqlite", "file:"+strings.ReplaceAll(filepath.Join(dir, "canvas.db"), "?", "%3f")+
		"?_pragma=journal_mode(wal)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS canvases (
			id TEXT PRIMARY KEY, project TEXT NOT NULL, revision INTEGER NOT NULL, doc TEXT NOT NULL,
			ui TEXT NOT NULL, origin TEXT NOT NULL, window TEXT NOT NULL, updated INTEGER NOT NULL);
		CREATE TABLE IF NOT EXISTS versions (
			canvas TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
			doc TEXT NOT NULL, action TEXT NOT NULL, changed TEXT NOT NULL, at INTEGER NOT NULL,
			PRIMARY KEY (canvas, revision));`)
	if err != nil {
		return nil, err
	}
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		return nil, err
	}
	if version < 2 {
		if _, err := db.Exec(`BEGIN; ALTER TABLE canvases ADD COLUMN files TEXT NOT NULL DEFAULT '{}'; PRAGMA user_version = 2; COMMIT;`); err != nil {
			return nil, err
		}
	}
	return &Store{db}, nil
}

func pack(v any) string { raw, _ := json.Marshal(v); return string(raw) }

const columns = `id, project, revision, doc, ui, origin, files, updated`

func scan(row interface{ Scan(...any) error }) (*Canvas, error) {
	var c Canvas
	var doc, ui, origin, files string
	var at int64
	if err := row.Scan(&c.ID, &c.Project, &c.Revision, &doc, &ui, &origin, &files, &at); err != nil {
		return nil, err
	}
	c.Updated = time.UnixMilli(at)
	return &c, errors.Join(json.Unmarshal([]byte(doc), &c.Doc), json.Unmarshal([]byte(ui), &c.UI), json.Unmarshal([]byte(origin), &c.Origin),
		json.Unmarshal([]byte(files), &c.Files))
}

func (s *Store) get(id string) (*Canvas, error) {
	c, err := scan(s.db.QueryRow(`SELECT `+columns+` FROM canvases WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fail("not_found", "No canvas is called %q. Run rex-canvas list to see them.", id)
	}
	return c, err
}

func (s *Store) all() ([]*Canvas, error) {
	rows, err := s.db.Query(`SELECT ` + columns + ` FROM canvases ORDER BY updated DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*Canvas
	for rows.Next() {
		c, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// latest finds the canvas a terminal means when it doesn't name one.
func (s *Store) latest(window, project string) string {
	var id string
	if window != "" {
		s.db.QueryRow(`SELECT id FROM canvases WHERE window = ? ORDER BY updated DESC LIMIT 1`, window).Scan(&id)
	}
	if id == "" && project != "" {
		s.db.QueryRow(`SELECT id FROM canvases WHERE project = ? ORDER BY updated DESC LIMIT 1`, project).Scan(&id)
	}
	return id
}

// save writes a canvas and, when the document changed, its new version.
func (s *Store) save(c *Canvas, version *Version) error {
	c.Updated = time.Now()
	at := c.Updated.UnixMilli()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	doc := pack(c.Doc)
	if _, err := tx.Exec(`INSERT INTO canvases (id, project, revision, doc, ui, origin, files, window, updated) VALUES (?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET project=excluded.project, revision=excluded.revision, doc=excluded.doc, ui=excluded.ui,
		origin=excluded.origin, files=excluded.files, window=excluded.window, updated=excluded.updated`,
		c.ID, c.Project, c.Revision, doc, pack(c.UI), pack(c.Origin), pack(c.Files), c.Origin.Window, at); err != nil {
		return err
	}
	if version != nil {
		if _, err := tx.Exec(`INSERT INTO versions (canvas, revision, doc, action, changed, at) VALUES (?,?,?,?,?,?)`,
			c.ID, c.Revision, doc, version.Action, pack(version.Changed), at); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) saveUI(c *Canvas) error {
	_, err := s.db.Exec(`UPDATE canvases SET ui = ? WHERE id = ?`, pack(c.UI), c.ID)
	return err
}

func (s *Store) versions(id string) ([]Version, error) {
	rows, err := s.db.Query(`SELECT revision, action, changed, at FROM versions WHERE canvas = ? ORDER BY revision`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Version{}
	for rows.Next() {
		var v Version
		var changed string
		var at int64
		if err := rows.Scan(&v.Revision, &v.Action, &changed, &at); err != nil {
			return nil, err
		}
		json.Unmarshal([]byte(changed), &v.Changed)
		v.At = time.UnixMilli(at).Format(time.RFC3339)
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) version(id string, revision int) (object, error) {
	var raw string
	err := s.db.QueryRow(`SELECT doc FROM versions WHERE canvas = ? AND revision = ?`, id, revision).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, fail("not_found", "Canvas %q has no v%d. Run rex-canvas history.", id, revision)
	}
	if err != nil {
		return nil, err
	}
	var doc object
	return doc, json.Unmarshal([]byte(raw), &doc)
}

func (s *Store) delete(id string) error {
	_, err := s.db.Exec(`DELETE FROM canvases WHERE id = ?`, id)
	return err
}

var notSlug = regexp.MustCompile(`[^a-z0-9]+`)

func slug(title string) string {
	s := strings.Trim(notSlug.ReplaceAllString(strings.ToLower(title), "-"), "-")
	if len(s) > 60 {
		s = strings.Trim(s[:60], "-")
	}
	if s == "" {
		return "canvas"
	}
	return s
}

func (s *Store) files(id string) (map[string]File, error) {
	var raw string
	if err := s.db.QueryRow(`SELECT files FROM canvases WHERE id = ?`, id).Scan(&raw); err != nil {
		return nil, err
	}
	var files map[string]File
	return files, json.Unmarshal([]byte(raw), &files)
}

func (s *Store) saveFiles(c *Canvas) error {
	_, err := s.db.Exec(`UPDATE canvases SET files = ? WHERE id = ?`, pack(c.Files), c.ID)
	return err
}
