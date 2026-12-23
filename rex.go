package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

func (o Origin) rex(stdin string, args ...string) ([]byte, error) {
	if o.Rex == "" {
		return nil, fail("no_rex", "The rex command isn't available")
	}
	if o.Server != "" {
		args = append([]string{"-S", o.Server}, args...)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, o.Rex, args...)
	cmd.Stdin = strings.NewReader(stdin)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return nil, fail("no_rex", "rex: %s", msg)
		}
		return nil, fail("no_rex", "rex: %v", err)
	}
	return out, nil
}

type placed struct {
	Session string `json:"session_id"`
	Block   struct {
		Block  string `json:"block_id"`
		Window string `json:"window_id"`
	} `json:"block"`
}

func (o Origin) inspect(block string) (placed, error) {
	var p placed
	out, err := o.rex("", "block", "inspect", block, "--json")
	if err == nil {
		err = json.Unmarshal(out, &p)
	}
	return p, err
}

func (o Origin) foreground(block string) (*Process, error) {
	var p struct{ Foreground *Process }
	out, err := o.rex("", "block", "call", "-b", block, "process")
	if err == nil {
		err = json.Unmarshal(out, &p)
	}
	return p.Foreground, err
}

func findRex() string {
	if path, err := exec.LookPath("rex"); err == nil {
		return path
	}
	home, _ := os.UserHomeDir()
	for _, dir := range []string{os.Getenv("REX_BIN_DIR"), filepath.Join(home, "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS")} {
		if path := filepath.Join(dir, "rex"); dir != "" {
			if _, err := os.Stat(path); err == nil {
				return path
			}
		}
	}
	return ""
}

// here describes the terminal this command runs in. REX_BLOCK decides, never
// the pane that happens to have focus.
func here() Origin {
	o := Origin{Rex: findRex(), Server: os.Getenv("REX_SERVER")}
	block := os.Getenv("REX_BLOCK")
	if o.Rex == "" || block == "" {
		return o
	}
	p, err := o.inspect(block)
	if err != nil {
		return o
	}
	o.Session, o.Window, o.Block = p.Session, p.Block.Window, p.Block.Block
	if fg, err := o.foreground(o.Block); err == nil && fg != nil && !shells.MatchString(fg.Name) {
		o.Agent = fg
	}
	return o
}

var shells = regexp.MustCompile(`^-?(ba|z|fi|k|mk|ok|pdk|da|a|c|tc)?sh$|^-?(nu|nushell|pwsh|yash|login|rex-canvas.*|rex)$`)
var controls = regexp.MustCompile(`[\x00-\x08\x0b-\x1f\x7f\x{80}-\x{9f}]`)

const replyLimit = 64000

// deliver pastes approved text into the agent that opened the canvas. It
// refuses unless that same process is still in front and accepts pastes.
func deliver(o Origin, mode, message string) error {
	message = strings.TrimSpace(strings.ReplaceAll(message, "\r\n", "\n"))
	switch {
	case message == "":
		return fail("refused", "Write something to send first.")
	case len(message) > replyLimit:
		return fail("refused", "That's over 64 KB. Shorten it or copy it instead.")
	case controls.MatchString(message):
		return fail("refused", "The message has terminal control characters. Remove them first.")
	case o.Agent == nil || o.Block == "":
		return fail("refused", "No running agent opened this canvas. Copy the message instead.")
	}
	now, err := o.foreground(o.Block)
	if err != nil {
		return fail("refused", "The agent's pane is gone. Copy the message instead.")
	}
	if now == nil || *now != *o.Agent {
		return fail("refused", "%s is no longer running in that pane. Copy the message instead.", o.Agent.Name)
	}
	out, err := o.rex("", "block", "call", "-b", o.Block, "modes")
	var modes struct {
		Modes []struct {
			Name string
			Set  bool
		}
	}
	if err == nil {
		err = json.Unmarshal(out, &modes)
	}
	protected := false
	for _, m := range modes.Modes {
		protected = protected || (m.Name == "bracketed_paste" && m.Set)
	}
	if err != nil || !protected {
		return fail("refused", "%s isn't accepting pastes right now. Copy the message instead.", o.Agent.Name)
	}
	data := "\x1b[200~" + message + "\x1b[201~"
	if mode == "send" {
		data += "\r"
	}
	_, err = o.rex(pack(object{"data": data}), "block", "call", "-b", o.Block, "write", "-")
	return err
}

func projectOf(dir string) string {
	for d := dir; ; d = filepath.Dir(d) {
		if _, err := os.Stat(filepath.Join(d, ".git")); err == nil {
			return d
		}
		if d == filepath.Dir(d) {
			return dir
		}
	}
}
