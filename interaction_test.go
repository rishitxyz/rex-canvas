package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestPrivateQuestion(t *testing.T) {
	start(t)
	a := dial(t)
	must(t, a, "open", object{"doc": doc(t, pipeline)})
	p := pane(t, "pipeline")
	q := object{"canvas": "pipeline", "block": "block:pane", "request": object{"kind": "ask", "questions": []object{{"prompt": "Where?", "choices": []string{"here", "there"}}}}}
	id := must(t, a, "request", q)["id"]
	if id == nil {
		t.Fatal("missing request ID")
	}
	replyTo := object{"id": id, "status": "answered", "answers": []string{"here"}}
	if code(dial(t).call("respond", replyTo, nil)) != "protocol" {
		t.Fatal("agent could answer")
	}
	if code(pane(t, "pipeline").call("respond", replyTo, nil)) != "refused" {
		t.Fatal("another pane could answer")
	}
	if code(p.call("respond", object{"id": id, "status": "approved"}, nil)) != "invalid" {
		t.Fatal("question accepted approval")
	}
	must(t, p, "respond", replyTo)
	result := response(t, a)
	if result["id"] != id || list(result, "answers")[0] != "here" {
		t.Fatal(result)
	}
	if code(p.call("respond", replyTo, nil)) != "refused" {
		t.Fatal("answered twice")
	}
	state, _ := json.Marshal(must(t, a, "state", object{"canvas": "pipeline"}))
	if strings.Contains(string(state), "Where?") || strings.Contains(string(state), "here\"") {
		t.Fatal(string(state))
	}
}

func response(t *testing.T, a *Link) object {
	t.Helper()
	a.conn.SetReadDeadline(time.Now().Add(time.Second))
	defer a.conn.SetReadDeadline(time.Time{})
	var result object
	a.push = func(r reply) {
		if r.Event == "response" {
			json.Unmarshal(r.Data, &result)
		}
	}
	for result == nil {
		if err := a.next(); err != nil {
			t.Fatal(err)
		}
	}
	return result
}

func TestPendingRequestsFollowPaneLifetime(t *testing.T) {
	start(t)
	a, b := dial(t), dial(t)
	must(t, a, "open", object{"doc": doc(t, pipeline)})
	p := pane(t, "pipeline")
	q := object{"canvas": "pipeline", "block": "block:pane", "request": object{"kind": "approve", "title": "Publish?"}}
	first := must(t, a, "request", q)["id"]
	second := must(t, b, "request", q)["id"]
	var pending []any
	p.push = func(f reply) {
		if f.Event == "request" {
			pending = append(pending, change(string(f.Data))["request"].(object)["id"])
		}
	}
	must(t, p, "attach", object{})
	if len(pending) < 2 || pending[len(pending)-2] != first || pending[len(pending)-1] != second {
		t.Fatal(pending)
	}
	must(t, p, "respond", object{"id": second, "status": "denied"})
	if result := response(t, b); result["status"] != "denied" || result["id"] != second {
		t.Fatal(result)
	}
	p.conn.Close()
	if result := response(t, a); result["status"] != "cancelled" || result["id"] != first {
		t.Fatal(result)
	}
}

func TestRequestValidation(t *testing.T) {
	q := interaction{Kind: "ask", Questions: []question{{Prompt: "Version?", Choices: []string{"1", "2"}}, {Prompt: "Why?"}}}
	if !q.accepts(answer{Status: "answered", Answers: []string{"1", "Works"}}) {
		t.Fatal("valid answers refused")
	}
	for _, bad := range [][]string{{"1"}, {"3", "Works"}, {"2", " "}} {
		if q.accepts(answer{Status: "answered", Answers: bad}) {
			t.Fatal(bad)
		}
	}
	if (interaction{Kind: "secret"}).validate() == nil {
		t.Fatal("secret prompt allowed over socket")
	}
	r := interaction{Kind: "review", Body: "a\nb"}
	if r.accepts(answer{Status: "approved", Comments: map[int]string{3: "off the end"}}) {
		t.Fatal("invalid comment line")
	}
	var tail logTail
	tail.Write([]byte(strings.Repeat("a", 65536)))
	tail.Write([]byte("last"))
	if len(tail.String()) != 16<<10 || !strings.HasSuffix(tail.String(), "last") {
		t.Fatal("tail lost")
	}
}
