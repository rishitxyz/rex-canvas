package main

import (
	"crypto/rand"
	"slices"
	"strings"
)

type question struct {
	Prompt  string   `json:"prompt"`
	Choices []string `json:"choices,omitempty"`
}

type interaction struct {
	ID        string     `json:"id"`
	Caller    string     `json:"caller,omitempty"`
	Kind      string     `json:"kind"`
	Title     string     `json:"title,omitempty"`
	Body      string     `json:"body,omitempty"`
	Questions []question `json:"questions,omitempty"`
}

type answer struct {
	ID       string         `json:"id"`
	Status   string         `json:"status"`
	Answers  []string       `json:"answers,omitempty"`
	Comments map[int]string `json:"comments,omitempty"`
	Note     string         `json:"note,omitempty"`
}

// Requests belong to two live connections. They never enter a document,
// the UI patch stream, activity subscriptions or the version store.
type pendingRequest struct {
	interaction
	owner, pane *client
	log         string
}

func (r interaction) validate() error {
	if len(r.Caller) > 4096 || len(r.Title) > 4096 || len(r.Body) > 256<<10 {
		return fail("invalid", "Caller or title exceeds 4 KiB or content exceeds 256 KiB")
	}
	switch r.Kind {
	case "ask":
		if len(r.Questions) < 1 || len(r.Questions) > 32 {
			return fail("invalid", "Supply 1–32 questions")
		}
		for _, q := range r.Questions {
			if strings.TrimSpace(q.Prompt) == "" || len(q.Prompt) > 4096 || len(q.Choices) > 32 {
				return fail("invalid", "Each question needs a prompt up to 4 KiB and at most 32 choices")
			}
			seen := map[string]bool{}
			for _, choice := range q.Choices {
				if strings.TrimSpace(choice) == "" || seen[choice] || len(choice) > 512 {
					return fail("invalid", "Choices must be distinct, nonempty and at most 512 bytes")
				}
				seen[choice] = true
			}
		}
	case "review", "approve", "run":
		if r.Kind == "review" && strings.Count(r.Body, "\n") >= 4000 {
			return fail("invalid", "Review exceeds 4000 lines. Split it by file or section.")
		}
		if strings.TrimSpace(r.Title) == "" || (r.Kind == "review" && strings.TrimSpace(r.Body) == "") {
			return fail("invalid", "Provide a title and nonempty review content")
		}
	default:
		return fail("invalid", "Unknown request kind")
	}
	return nil
}

func (r interaction) accepts(a answer) bool {
	if a.Status == "cancelled" {
		return len(a.Answers) == 0 && len(a.Comments) == 0 && a.Note == ""
	}
	if len(a.Note) > 16384 || (r.Kind != "review" && len(a.Comments) > 0) || (r.Kind != "ask" && len(a.Answers) > 0) {
		return false
	}
	switch r.Kind {
	case "ask":
		if a.Status != "answered" || len(a.Answers) != len(r.Questions) {
			return false
		}
		for i, q := range r.Questions {
			v := a.Answers[i]
			if strings.TrimSpace(v) == "" || len(v) > 16384 || (len(q.Choices) > 0 && !slices.Contains(q.Choices, v)) {
				return false
			}
		}
		return true
	case "approve":
		return a.Status == "approved" || a.Status == "denied"
	case "review":
		lines := strings.Count(r.Body, "\n") + 1
		for line, note := range a.Comments {
			if line < 1 || line > lines || strings.TrimSpace(note) == "" || len(note) > 16384 {
				return false
			}
		}
		return a.Status == "approved" || a.Status == "changes_requested"
	}
	return false
}

func (s *Server) begin(owner *client, p params) (object, error) {
	if err := p.Request.validate(); err != nil {
		return nil, err
	}
	var pane *client
	for c := range s.clients {
		if c.role == "pane" && c.canvas == p.Canvas && c.block == p.Block {
			if pane != nil {
				return nil, fail("refused", "Ambiguous pane")
			}
			pane = c
		}
	}
	if pane == nil {
		return nil, fail("not_rendered", "Open the target canvas in a pane first")
	}
	count := 0
	for _, r := range s.requests {
		if r.owner == owner {
			return nil, fail("refused", "Already waiting for an answer")
		}
		if r.pane == pane {
			count++
		}
	}
	if count >= 16 {
		return nil, fail("refused", "This pane already has 16 pending requests")
	}
	p.Request.ID = rand.Text()
	r := &pendingRequest{interaction: p.Request, owner: owner, pane: pane}
	s.requests = append(s.requests, r)
	r.send()
	return object{"id": r.ID}, nil
}

func (r *pendingRequest) send() {
	r.pane.send(Frame{Event: "request", Data: object{"canvas": r.pane.canvas, "request": r.interaction, "log": r.log}})
}

func (s *Server) finish(i int, a answer) {
	r := s.requests[i]
	s.requests = slices.Delete(s.requests, i, i+1)
	if s.clients[r.owner] {
		r.owner.send(Frame{Event: "response", Data: a})
	}
	if s.clients[r.pane] {
		r.pane.send(Frame{Event: "resolved", Data: object{"id": r.ID, "status": a.Status}})
	}
}

func (s *Server) cancelRequests(c *client) {
	for i := len(s.requests) - 1; i >= 0; i-- {
		r := s.requests[i]
		if r.owner == c || r.pane == c {
			s.finish(i, answer{ID: r.ID, Status: "cancelled"})
		}
	}
}

func (s *Server) respond(c *client, a answer) (object, error) {
	for i, r := range s.requests {
		if r.ID != a.ID || r.pane != c {
			continue
		}
		if !r.accepts(a) {
			return nil, fail("invalid", "Invalid response to %s", r.Kind)
		}
		s.finish(i, a)
		return object{"accepted": true}, nil
	}
	return nil, fail("refused", "This request is no longer pending in this pane")
}

func (s *Server) progress(c *client, p params) (object, error) {
	for i, r := range s.requests {
		if r.owner != c || r.Kind != "run" || r.ID != p.ID {
			continue
		}
		if len(p.Text) > 65536 || !slices.Contains([]string{"", "completed", "failed"}, p.Status) {
			return nil, fail("invalid", "Invalid progress update")
		}
		if p.Text != r.log {
			r.log = p.Text
			r.pane.send(Frame{Event: "progress", Data: object{"id": r.ID, "log": r.log}})
		}
		if p.Status != "" {
			s.finish(i, answer{ID: r.ID, Status: p.Status})
		}
		return object{"active": true}, nil
	}
	return object{"active": false}, nil
}
