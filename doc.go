package main

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"golang.org/x/text/language"
	"golang.org/x/text/message"
)

//go:embed schema/canvas-1.schema.json
var schemaJSON []byte

type object = map[string]any

var schema = func() *jsonschema.Schema {
	parsed, err := jsonschema.UnmarshalJSON(bytes.NewReader(schemaJSON))
	if err != nil {
		panic(err)
	}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource("canvas-1", parsed); err != nil {
		panic(err)
	}
	return compiler.MustCompile("canvas-1")
}()

// Failure is an error an agent can act on. Code decides the exit status.
type Failure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (f *Failure) Error() string { return f.Message }

func fail(code, format string, args ...any) *Failure {
	return &Failure{Code: code, Message: fmt.Sprintf(format, args...)}
}

func clone[T any](value T) T {
	raw, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	var out T
	if err := json.Unmarshal(raw, &out); err != nil {
		panic(err)
	}
	return out
}

func text(o object, key string) string { s, _ := o[key].(string); return s }
func list(o object, key string) []any  { l, _ := o[key].([]any); return l }
func objects(o object, key string) []object {
	var out []object
	for _, v := range list(o, key) {
		if m, ok := v.(object); ok {
			out = append(out, m)
		}
	}
	return out
}

// walk visits every component, including those inside tabs.
func walk(components []any, path string, visit func(c object, path string)) {
	for i, v := range components {
		c, ok := v.(object)
		if !ok {
			continue
		}
		at := fmt.Sprintf("%s/%d", path, i)
		visit(c, at)
		for j, tab := range objects(c, "tabs") {
			walk(list(tab, "components"), fmt.Sprintf("%s/tabs/%d/components", at, j), visit)
		}
	}
}

func component(doc object, id string) object {
	var found object
	walk(list(doc, "components"), "components", func(c object, _ string) {
		if text(c, "id") == id {
			found = c
		}
	})
	return found
}

func componentIDs(doc object) []string {
	var ids []string
	walk(list(doc, "components"), "components", func(c object, _ string) { ids = append(ids, text(c, "id")) })
	return ids
}

func unknownComponent(doc object, id string) *Failure {
	return fail("not_found", "No component has the id %q. This canvas has: %s", id, strings.Join(componentIDs(doc), ", "))
}

// tabsAround lists the tabs that must be active for a component to show.
func tabsAround(components []any, id string) object {
	for _, v := range components {
		c, _ := v.(object)
		if text(c, "id") == id {
			return object{}
		}
		for _, tab := range objects(c, "tabs") {
			if found := tabsAround(list(tab, "components"), id); found != nil {
				found[text(c, "id")] = text(tab, "id")
				return found
			}
		}
	}
	return nil
}

func edgeIDs(list []any) {
	for _, v := range list {
		if e, ok := v.(object); ok && text(e, "id") == "" && text(e, "from") != "" {
			e["id"] = text(e, "from") + "->" + text(e, "to")
		}
	}
}

func normalize(components []any) {
	walk(components, "", func(c object, _ string) { edgeIDs(list(c, "edges")) })
}

var itemLists = []string{"nodes", "edges", "actors", "messages", "tabs", "variants"}

// hasItem reports whether an item of a component still exists.
func hasItem(doc, c object, item string) bool {
	switch text(c, "type") {
	case "table":
		n, err := strconv.Atoi(item)
		return err == nil && n >= 1 && n <= len(list(c, "rows"))
	case "chart", "html":
		return true // Only the page itself knows which elements it has.
	case "simulation":
		return packetItem.MatchString(item)
	case "source":
		ref, err := parseSource(item)
		return err == nil && checkSource(doc, ref) == nil
	}
	for _, key := range itemLists {
		for _, x := range objects(c, key) {
			if text(x, "id") == item {
				return true
			}
		}
	}
	return false
}

var packetItem = regexp.MustCompile(`^packet-\d+$`)
var sourceItem = regexp.MustCompile(`^(.+):(\d+)(?:-(\d+))?$`)

func parseSource(s string) (object, error) {
	m := sourceItem.FindStringSubmatch(s)
	if m == nil {
		return nil, fail("usage", "Write a source location as path:line or path:first-last, not %q", s)
	}
	line, _ := strconv.Atoi(m[2])
	end := line
	if m[3] != "" {
		end, _ = strconv.Atoi(m[3])
	}
	return object{"path": m[1], "line": float64(line), "end": float64(end)}, nil
}

func checkSource(doc, ref object) error {
	sources, _ := doc["sources"].(object)
	src, ok := sources[text(ref, "path")].(object)
	if !ok {
		var have []string
		for path := range sources {
			have = append(have, path)
		}
		sort.Strings(have)
		return fmt.Errorf("source %q isn't in sources (have: %s)", text(ref, "path"), strings.Join(have, ", "))
	}
	line, ok := ref["line"].(float64)
	if !ok {
		return nil
	}
	first := 1.0
	if n, ok := src["start"].(float64); ok {
		first = n
	}
	last := first + float64(strings.Count(strings.TrimSuffix(text(src, "text"), "\n"), "\n"))
	end, ok := ref["end"].(float64)
	if !ok {
		end = line
	}
	if line < first || end > last || end < line {
		return fmt.Errorf("lines %v-%v are outside %s, which has lines %v-%v", line, end, text(ref, "path"), first, last)
	}
	return nil
}

func validate(doc object) error {
	var problems []string
	if err := schema.Validate(doc); err != nil {
		var ve *jsonschema.ValidationError
		if !errors.As(err, &ve) {
			return err
		}
		printer := message.NewPrinter(language.English)
		var leaves func(e *jsonschema.ValidationError)
		leaves = func(e *jsonschema.ValidationError) {
			if len(e.Causes) == 0 {
				at := strings.Join(e.InstanceLocation, "/")
				if at == "" {
					at = "document"
				}
				problems = append(problems, at+": "+e.ErrorKind.LocalizedString(printer))
			}
			for _, c := range e.Causes {
				leaves(c)
			}
		}
		leaves(ve)
	} else {
		problems = meaning(doc)
	}
	if len(problems) == 0 {
		return nil
	}
	sort.Strings(problems)
	unique := problems[:1]
	for _, p := range problems[1:] {
		if p != unique[len(unique)-1] {
			unique = append(unique, p)
		}
	}
	return &Failure{Code: "invalid", Message: "Invalid canvas:\n  " + strings.Join(unique, "\n  "), Data: unique}
}

// meaning checks what a JSON Schema can't: unique IDs and links that resolve.
func meaning(doc object) []string {
	var problems []string
	at := map[string]string{}
	kinds := map[string]string{}
	report := func(path, format string, args ...any) {
		problems = append(problems, path+": "+fmt.Sprintf(format, args...))
	}
	walk(list(doc, "components"), "components", func(c object, path string) {
		id := text(c, "id")
		if first, dup := at[id]; dup {
			report(path, "the id %q is already used at %s", id, first)
		}
		at[id], kinds[id] = path, text(c, "type")
	})
	source := func(path string, o object) {
		if ref, ok := o["source"].(object); ok {
			if err := checkSource(doc, ref); err != nil {
				report(path+"/source", "%v", err)
			}
		}
	}
	params := func(path string, o object) {
		p, _ := o["params"].(object)
		for key, v := range p {
			if ref, ok := v.(object); ok && kinds[text(ref, "$ref")] != "slider" {
				report(path+"/params/"+key, "$ref %q must name a slider in this canvas", text(ref, "$ref"))
			}
		}
	}
	walk(list(doc, "components"), "components", func(c object, path string) {
		for _, key := range itemLists {
			seen := map[string]bool{}
			for i, x := range objects(c, key) {
				id, here := text(x, "id"), fmt.Sprintf("%s/%s/%d", path, key, i)
				if seen[id] {
					hint := ""
					if key == "edges" {
						hint = ". Give parallel edges their own ids"
					}
					report(here, "duplicate id %q%s", id, hint)
				}
				seen[id] = true
				source(here, x)
			}
		}
		ends := func(key, points string) {
			for i, x := range objects(c, key) {
				for _, end := range []string{"from", "to"} {
					ok := false
					for _, p := range objects(c, points) {
						ok = ok || text(p, "id") == text(x, end)
					}
					if !ok {
						report(fmt.Sprintf("%s/%s/%d/%s", path, key, i, end), "no %s has the id %q", strings.TrimSuffix(points, "s"), text(x, end))
					}
				}
			}
		}
		switch text(c, "type") {
		case "graph":
			ends("edges", "nodes")
		case "sequence":
			ends("messages", "actors")
		case "source":
			if err := checkSource(doc, c); err != nil {
				report(path, "%v", err)
			}
		case "html":
			if err := checkSource(doc, object{"path": c["path"]}); err != nil {
				report(path, "%v", err)
			} else if src := doc["sources"].(object)[text(c, "path")].(object); src["start"] != nil && src["start"] != 1.0 {
				report(path, "%s is an excerpt. A page needs the whole file", text(c, "path"))
			}
		case "slider":
			lo, hi, v := c["min"].(float64), c["max"].(float64), c["value"].(float64)
			if lo >= hi || v < lo || v > hi {
				report(path, "needs min < max and a value between them")
			}
		case "simulation":
			params(path, c)
			if text(c, "view") == "queue" && text(c, "model") != "ordered-queue" {
				report(path+"/view", "queue needs the ordered-queue model")
			}
		case "compare":
			if kinds[text(c, "of")] != "simulation" {
				report(path+"/of", "%q must name a simulation in this canvas", text(c, "of"))
			}
			for i, v := range objects(c, "variants") {
				params(fmt.Sprintf("%s/variants/%d", path, i), v)
			}
		case "table":
			for i, row := range list(c, "rows") {
				if n, want := len(row.([]any)), len(list(c, "columns")); n != want {
					report(fmt.Sprintf("%s/rows/%d", path, i), "has %d cells for %d columns", n, want)
				}
			}
		case "chart":
			_, named := first(list(c, "data")).(object)
			for i, v := range list(c, "data") {
				if _, ok := v.(object); ok != named {
					report(fmt.Sprintf("%s/data/%d", path, i), "use either numbers or named series, not both")
				}
			}
		}
	})
	return problems
}

func first(l []any) any {
	if len(l) == 0 {
		return nil
	}
	return l[0]
}

// merge applies a change to a component. Objects merge, null deletes a key, and
// lists of things with IDs merge by ID, so a change carries only what changed.
func merge(old, change any) any {
	switch change := change.(type) {
	case object:
		base, ok := old.(object)
		if !ok {
			base = object{}
		}
		for key, v := range change {
			if v == nil {
				delete(base, key)
			} else {
				base[key] = merge(base[key], v)
			}
		}
		return base
	case []any:
		base, ok := old.([]any)
		if !ok || !identified(base) || !identified(change) || len(change) == 0 {
			for i, v := range change {
				change[i] = merge(nil, v)
			}
			return change
		}
		out := append([]any{}, base...)
		for _, v := range change {
			item := v.(object)
			at := -1
			for i, b := range out {
				if text(b.(object), "id") == text(item, "id") {
					at = i
				}
			}
			switch {
			case item["$remove"] == true && at >= 0:
				out = append(out[:at], out[at+1:]...)
			case item["$remove"] == true:
			case at >= 0:
				out[at] = merge(out[at], item)
			default:
				out = append(out, merge(nil, item))
			}
		}
		return out
	}
	return change
}

func identified(l []any) bool {
	for _, v := range l {
		if o, ok := v.(object); !ok || text(o, "id") == "" {
			return false
		}
	}
	return true
}

// Op is one step of a patch. Exactly one of Update, Append and Remove is set,
// or none when the step only changes the title, notice or sources.
type Op struct {
	Update  string `json:"update,omitempty"`
	With    object `json:"with,omitempty"`
	Append  []any  `json:"append,omitempty"`
	Into    string `json:"into,omitempty"`
	After   string `json:"after,omitempty"`
	Remove  string `json:"remove,omitempty"`
	Title   string `json:"title,omitempty"`
	Notice  string `json:"notice,omitempty"`
	Sources object `json:"sources,omitempty"`
}

// apply returns a new document, or an error and no change at all.
func apply(doc object, ops []Op) (object, error) {
	next := clone(doc)
	for i, op := range ops {
		if err := applyOne(next, clone(op)); err != nil {
			if len(ops) > 1 {
				err.Message = fmt.Sprintf("Step %d: %s", i+1, err.Message)
			}
			return nil, err
		}
	}
	if err := validate(next); err != nil {
		return nil, err
	}
	return next, nil
}

func applyOne(doc object, op Op) *Failure {
	if op.Title != "" {
		doc["title"] = op.Title
	}
	if op.Notice != "" {
		doc["notice"] = op.Notice
	}
	if len(op.Sources) > 0 {
		doc["sources"] = merge(doc["sources"], op.Sources)
	}
	switch {
	case op.Update != "":
		c := component(doc, op.Update)
		if c == nil {
			return unknownComponent(doc, op.Update)
		}
		for _, key := range []string{"id", "type"} {
			if v, ok := op.With[key]; ok && v != c[key] {
				return fail("invalid", "An update can't change the %s of %q. Remove it and append a new component.", key, op.Update)
			}
		}
		normalize([]any{op.With})
		merge(c, op.With)
	case op.Remove != "":
		if !remove(doc, "components", op.Remove) {
			return unknownComponent(doc, op.Remove)
		}
	case len(op.Append) > 0:
		normalize(op.Append)
		return insert(doc, op)
	}
	return nil
}

func remove(o object, key, id string) bool {
	items := list(o, key)
	for i, v := range items {
		c := v.(object)
		if text(c, "id") == id {
			o[key] = append(append([]any{}, items[:i]...), items[i+1:]...)
			return true
		}
		for _, tab := range objects(c, "tabs") {
			if remove(tab, "components", id) {
				return true
			}
		}
	}
	return false
}

func insert(doc object, op Op) *Failure {
	if op.After != "" {
		var place func(o object) bool
		place = func(o object) bool {
			items := list(o, "components")
			for i, v := range items {
				c := v.(object)
				if text(c, "id") == op.After {
					out := append([]any{}, items[:i+1]...)
					o["components"] = append(append(out, op.Append...), items[i+1:]...)
					return true
				}
				for _, tab := range objects(c, "tabs") {
					if place(tab) {
						return true
					}
				}
			}
			return false
		}
		if !place(doc) {
			return unknownComponent(doc, op.After)
		}
		return nil
	}
	target := doc
	if op.Into != "" {
		target = nil
		walk(list(doc, "components"), "", func(c object, _ string) {
			for _, tab := range objects(c, "tabs") {
				if text(c, "id")+"/"+text(tab, "id") == op.Into || text(tab, "id") == op.Into {
					target = tab
				}
			}
		})
		if target == nil {
			return fail("not_found", "No tab is called %q. Write it as tabs-id/tab-id.", op.Into)
		}
	}
	target["components"] = append(list(target, "components"), op.Append...)
	return nil
}

// changed lists the components that differ between two documents.
func changed(before, after object) []string {
	out := []string{}
	walk(list(after, "components"), "", func(c object, _ string) {
		old := component(before, text(c, "id"))
		if old == nil || !reflect.DeepEqual(shallow(old), shallow(c)) || text(c, "type") == "html" && page(before, c) != page(after, c) {
			out = append(out, text(c, "id"))
		}
	})
	for _, id := range componentIDs(before) {
		if component(after, id) == nil {
			out = append(out, id)
		}
	}
	return out
}

func page(doc, c object) string {
	sources, _ := doc["sources"].(object)
	src, _ := sources[text(c, "path")].(object)
	return text(src, "text")
}

// shallow drops a tab's contents, whose own components are compared separately.
func shallow(c object) object {
	if text(c, "type") != "tabs" {
		return c
	}
	out := object{}
	for k, v := range c {
		out[k] = v
	}
	var tabs []any
	for _, tab := range objects(c, "tabs") {
		var ids []any
		for _, inner := range objects(tab, "components") {
			ids = append(ids, inner["id"])
		}
		tabs = append(tabs, object{"id": tab["id"], "label": tab["label"], "components": ids})
	}
	out["tabs"] = tabs
	return out
}

// reconcile returns the UI changes a new document forces. Anything that still
// makes sense is left alone, so it's usually empty.
func reconcile(ui, doc object, revision int) object {
	patch := object{}
	drop := func(section, id string) {
		m, _ := patch[section].(object)
		if m == nil {
			m = object{}
			patch[section] = m
		}
		m[id] = nil
	}
	exists := func(sel object) bool {
		c := component(doc, text(sel, "component"))
		if c == nil {
			return false
		}
		item := text(sel, "item")
		return item == "" || hasItem(doc, c, item)
	}
	if sel, ok := ui["selection"].(object); ok && !exists(sel) {
		patch["selection"] = nil
		patch["lost"] = object{"component": sel["component"], "item": sel["item"], "label": sel["label"], "revision": float64(revision)}
	}
	if h, ok := ui["highlight"].(object); ok && !exists(h) {
		patch["highlight"] = nil
	}
	notes, _ := ui["notes"].(object)
	for id, v := range notes {
		if note, ok := v.(object); !ok || !exists(note) {
			drop("notes", id)
		}
	}
	for _, section := range []string{"tabs", "inputs", "views", "code", "open", "edits", "picking", "sizes"} {
		m, _ := ui[section].(object)
		for id, v := range m {
			c := component(doc, id)
			switch {
			case c == nil:
				drop(section, id)
			case section == "tabs":
				if !hasItem(doc, c, fmt.Sprint(v)) {
					drop(section, id)
				}
			case section == "inputs":
				n, ok := v.(float64)
				if text(c, "type") != "slider" || !ok {
					drop(section, id)
				} else if fixed := min(max(n, c["min"].(float64)), c["max"].(float64)); fixed != n {
					drop(section, id)
					patch[section].(object)[id] = fixed
				}
			case section == "code":
				if ref, ok := v.(object); !ok || checkSource(doc, ref) != nil {
					drop(section, id)
				}
			}
		}
	}
	return patch
}

// mergeUI is JSON Merge Patch: null deletes and lists replace.
func mergeUI(ui, patch object) object {
	for k, v := range patch {
		if v == nil {
			delete(ui, k)
		} else if p, ok := v.(object); ok {
			base, _ := ui[k].(object)
			if base == nil {
				base = object{}
			}
			ui[k] = mergeUI(base, p)
		} else {
			ui[k] = v
		}
	}
	return ui
}

func parseDoc(raw []byte) (object, error) {
	var doc object
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, jsonError(raw, err)
	}
	normalize(list(doc, "components"))
	return doc, validate(doc)
}

func jsonError(raw []byte, err error) error {
	var syntax *json.SyntaxError
	if errors.As(err, &syntax) {
		upTo := raw[:min(int(syntax.Offset), len(raw))]
		line := bytes.Count(upTo, []byte("\n")) + 1
		return fail("invalid", "Not valid JSON at line %d: %v", line, err)
	}
	return fail("invalid", "Not a canvas document: %v", err)
}
