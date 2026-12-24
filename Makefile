# Uses the Go on your PATH, or one unpacked in .tools/go.
GO := $(shell command -v go || echo $(CURDIR)/.tools/go/bin/go)
WEB := $(wildcard web/src/*) web/build.mjs web/package.json
BIN ?= $(HOME)/.local/bin

all: dist/rex-canvas dist/rex-canvas-host

dist/rex-canvas: $(wildcard *.go) go.mod web/dist/viewer.html schema/canvas-1.schema.json $(wildcard examples/*/*)
	$(GO) build -o $@ .

dist/rex-canvas-host: $(wildcard host/*.swift)
	mkdir -p dist
	swiftc -swift-version 5 -O $^ -o $@

web/dist/viewer.html: web/node_modules $(WEB)
	cd web && node build.mjs

web/node_modules: web/package-lock.json
	cd web && npm ci
	touch $@

test: all
	swiftc -swift-version 5 host/Sentry.swift host/test/main.swift -o dist/test-sentry
	dist/test-sentry
	$(GO) vet .
	$(GO) test .
	cd web && npm run -s typecheck && npm test

install: all
	mkdir -p $(BIN)
	ln -sfn $(CURDIR)/dist/rex-canvas $(BIN)/rex-canvas
	for d in $(HOME)/.claude $(HOME)/.codex; do [ ! -d $$d ] || { mkdir -p $$d/skills && ln -sfn $(CURDIR)/skills/rex-canvas $$d/skills/rex-canvas; }; done

uninstall:
	-dist/rex-canvas stop
	for l in $(BIN)/rex-canvas $(HOME)/.claude/skills/rex-canvas $(HOME)/.codex/skills/rex-canvas; do [ ! -L $$l ] || rm $$l; done

.PHONY: all test install uninstall
