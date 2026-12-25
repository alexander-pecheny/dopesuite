# Monorepo fan-out. xy/, dope/, spliff/ and chgksuite/ keep their own justfiles
# (run those directly when working inside one); dopeuikit/ and dopecore/ have
# none, so their recipes live here.

default:
    @just --list

# Go tests + frontend (bun) tests, all seven modules.
test: test-core test-uikit
    cd chgksuite && just test
    cd xy && just test
    cd dope && just test
    cd spliff && just test
    cd qy && just test

fmt: fmt-core fmt-uikit fmt-scripts
    cd chgksuite && just fmt
    cd xy && just fmt
    cd dope && just fmt
    cd spliff && just fmt
    cd qy && just fmt

vet: vet-core vet-uikit
    cd chgksuite && just vet
    cd xy && just vet
    cd dope && just vet
    cd spliff && just vet
    cd qy && just vet

# `just pre-commit` inside an app comes back here, because class-check and the
# kit's own gate are things no single module can run for itself.
#
# core.hooksPath lives in the shared .git/config, so once covers every worktree.
#
# Make every commit, in every checkout, pass the gate first (.githooks/pre-commit).
install-hooks:
    git config core.hooksPath .githooks

# The gate, wherever you are. A module's own faster one is `just check`.
pre-commit: pre-commit-core pre-commit-uikit class-check cyrillic-check strings-check slop-check
    cd chgksuite && just check
    cd xy && just check
    cd dope && just check
    cd spliff && just check
    cd qy && just check

# Vendor one more Lucide icon and regenerate every consumer. Icons are vendored
# rather than depended on: the build stays offline, and only shapes we actually
# use ship. Names are lucide.dev's — `just icons-add trash-2`.
icons-add name:
    #!/usr/bin/env bash
    set -euo pipefail
    ver=$(curl -sf https://registry.npmjs.org/lucide-static | python3 -c 'import json,sys; print(json.load(sys.stdin)["dist-tags"]["latest"])')
    tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    curl -sfL "https://registry.npmjs.org/lucide-static/-/lucide-static-$ver.tgz" | tar xz -C "$tmp"
    src="$tmp/package/icons/{{name}}.svg"
    test -f "$src" || { echo "no such Lucide icon: {{name}}" >&2; exit 1; }
    cp "$src" dopeuikit/icons/svg/
    just icons-gen
    echo "vendored {{name}} from lucide-static $ver"

# Regenerate every module's Catalog from its TOML (root docs/adr/0006).
generate-strings:
    cd dopeuikit && go generate ./i18nstrings
    cd chgksuite && go generate ./i18nstrings
    cd xy && go generate ./i18nstrings
    cd dope && go generate ./i18nstrings
    cd spliff && go generate ./i18nstrings
    cd qy && go generate ./i18nstrings

# Regenerate the icon set into Go, the vocabulary and both apps' TypeScript.
icons-gen:
    cd dopeuikit && go generate ./icons && go generate ./kit
    cd xy && go generate ./internal/ui
    cd dope && go generate ./dope/web/ui
    cd qy && go generate ./qy/web/ui

# The Vocabulary is closed where Go emits markup, but ~72% of the class names
# are written in TypeScript and core.css is shared by every app, so no single
# module can check either half. (xy's own dead-CSS test covers only the xy layer.)
#
# Fail when the two drift: a rule nothing emits, or a name nothing styles.
class-check: fmt-scripts
    go -C scripts/classcheck vet ./...
    go -C scripts/classcheck test ./...
    go -C scripts/classcheck run .

# The generator's own gate, then every module's Catalog: each app's
# generate-check knows only its own tags_gen.go, and no module can regenerate
# the kit's Catalog, so a stale *_gen would otherwise pass three green gates.
strings-check: fmt-scripts
    #!/usr/bin/env bash
    set -euo pipefail
    go -C scripts/i18nstringsgen vet ./...
    go -C scripts/i18nstringsgen test ./...
    # Compare each regenerated file against what was on disk, NOT against HEAD,
    # for the reason the apps' generate-check gives.
    tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    files=$(ls */i18nstrings/*_gen.go */assets/ts/i18nstrings_*_gen.ts */web/ts/i18nstrings_*_gen.ts */*/web/ts/i18nstrings_*_gen.ts)
    for f in $files; do mkdir -p "$tmp/$(dirname "$f")"; cp "$f" "$tmp/$f"; done
    just generate-strings
    rc=0
    for f in $files; do
      diff -q "$tmp/$f" "$f" >/dev/null || { echo "$f is stale w.r.t. its TOML: run 'just generate-strings'" >&2; rc=1; }
    done
    exit $rc

# User-facing Russian belongs in a Catalog (root docs/adr/0006). Fail on any
# Cyrillic in .go/.ts/.dopeui outside the catalogs, the generated files, the
# tests and scripts/cyrillic/allowlist.txt — which is the migration's burn-down,
# so a listed file that has no Cyrillic left fails too.
cyrillic-check: fmt-scripts
    go -C scripts/cyrillic vet ./...
    go -C scripts/cyrillic test ./...
    go -C scripts/cyrillic run .

# Two checks with sloplint (code.pecheny.me/pecheny/sloplint). The first fails
# on an error-level finding in a line changed since HEAD, so old findings only
# block you when you touch them. The second fails when the whole tree's slop
# score goes above max-slop-score in sloplint.toml. When the score drops, lower
# that ceiling to the new value so it cannot creep back up.
slop-check:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v sloplint >/dev/null || { echo "sloplint not found: cargo install --git https://code.pecheny.me/pecheny/sloplint" >&2; exit 1; }
    sloplint --diff HEAD
    limit=$(sed -n 's/^max-slop-score *= *//p' sloplint.toml)
    # The summary run exits 1 on any old error finding, so only its output counts.
    score=$(sloplint --format summary | jq .slop_score || true)
    [ -n "$score" ] || { echo "sloplint printed no summary" >&2; exit 1; }
    if awk -v s="$score" -v l="$limit" 'BEGIN { exit !(s > l) }'; then
      echo "slop score $(printf %.4f "$score") is above the ceiling $limit in sloplint.toml" >&2
      echo "see the worst offenders with: sloplint --warnings" >&2
      exit 1
    fi
    echo "slop score $(printf %.4f "$score") (ceiling $limit)"

# scripts/ holds Go modules (webbuild, classcheck, i18nstringsgen, cyrillic)
# that no module recipe reaches, so they had no fmt or vet until this.
fmt-scripts:
    #!/usr/bin/env bash
    set -euo pipefail
    mapfile -t files < <(find scripts -type f -name '*.go')
    ((${#files[@]} == 0)) || gofmt -w "${files[@]}"

# esbuild the frontend targets (shared toolchain, docs/adr/0001) — pure Go, no
# JS runtime. No args = all targets; `just build-web dope uikit` builds some.
build-web *targets:
    go -C scripts/webbuild run . {{targets}}

# Typecheck every tsconfig project in parallel with the native tsc binary,
# exec'd directly (bun only fetches it — no JS runtime in the loop). A test
# gate, deliberately not part of build-web: esbuild strips types unchecked, so
# the dev loop stays fast and types are enforced where tests run.
typecheck:
    #!/usr/bin/env bash
    set -euo pipefail
    [ -d node_modules ] || bun install --silent
    tsc=$(find node_modules -path '*@typescript/typescript-*/lib/tsc' -type f | head -1)
    [ -n "$tsc" ] || { echo "native tsc not found — run 'bun install'" >&2; exit 1; }
    pids=()
    for p in dopeuikit dope xy spliff qy dope/tsconfig.sw.json xy/tsconfig.sw.json xy/tsconfig.worker.json; do "$tsc" -p "$p" & pids+=($!); done
    "$tsc" -p dopecore/web --noEmit & pids+=($!)
    rc=0
    for pid in "${pids[@]}"; do wait "$pid" || rc=1; done
    exit $rc

## dopecore ###################################################################

test-core: typecheck
    cd dopecore && go test ./...
    bun test --parallel ./dopecore/jstest/

# Build @dopesuite/richtext (dopecore/web, MIT) into dopecore/web/dist and pack
# it there. The tarball is what goes to the npm registry.
pack-richtext:
    #!/usr/bin/env bash
    set -euo pipefail
    [ -d node_modules ] || bun install --silent
    tsc=$(find node_modules -path '*@typescript/typescript-*/lib/tsc' -type f | head -1)
    "$tsc" -p dopecore/web
    cd dopecore/web && npm pack --pack-destination dist

vet-core:
    cd dopecore && go vet ./...

fmt-core:
    #!/usr/bin/env bash
    set -euo pipefail
    cd dopecore
    mapfile -t files < <(find . -type f -name '*.go')
    ((${#files[@]} == 0)) || gofmt -w "${files[@]}"

tidy-check-core:
    cd dopecore && go mod tidy -diff

pre-commit-core: fmt-core vet-core tidy-check-core test-core

## dopeuikit ##################################################################

# The kit embeds its built assets/js/dist (root ADR-0001), so every recipe that
# compiles dopeuikit depends on build-web.
test-uikit: build-web typecheck
    cd dopeuikit && go test ./...
    bun test --parallel ./dopeuikit/jstest/

vet-uikit: build-web
    cd dopeuikit && go vet ./...

fmt-uikit:
    #!/usr/bin/env bash
    set -euo pipefail
    cd dopeuikit
    mapfile -t files < <(find . -type f -name '*.go')
    ((${#files[@]} == 0)) || gofmt -w "${files[@]}"

tidy-check-uikit:
    cd dopeuikit && go mod tidy -diff

# Nothing else regenerates a tags_gen.go, so a vocab.json edit that forgets
# `go generate` ships a typed builder that doesn't match the vocabulary. Both
# app overlays generate from the kit's vocab as well as their own, so a kit edit
# leaves them stale too — check all three, not just the kit.
#
# core.css is in the same list for the same reason: its uchu ramps are generated
# from palette/uchu.json, and a hand-edited rung is exactly the drift the ladder
# exists to prevent.
generate-check: build-web
    #!/usr/bin/env bash
    set -euo pipefail
    # Compare each regenerated file against what was on disk, NOT against HEAD:
    # a git diff also fires when vocab.json and tags_gen.go are both edited
    # correctly but not yet committed, which makes pre-commit unusable mid-change.
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    rc=0
    # "module gen-target file..." — one generate run may write several files
    # (./palette emits into two stylesheets, a Go file and a TypeScript one), and
    # checking only the first would let the others go stale silently.
    for target in "dopeuikit ./kit kit/tags_gen.go" \
                  "chgksuite ./i18nstrings i18nstrings/types_gen.go i18nstrings/ru_gen.go web/ts/i18nstrings_plural_gen.ts web/ts/i18nstrings_types_gen.ts web/ts/i18nstrings_ru_gen.ts" \
                  "xy ./i18nstrings i18nstrings/types_gen.go i18nstrings/ru_gen.go web/ts/i18nstrings_plural_gen.ts web/ts/i18nstrings_types_gen.ts web/ts/i18nstrings_ru_gen.ts" \
                  "dope ./i18nstrings i18nstrings/types_gen.go i18nstrings/ru_gen.go dope/web/ts/i18nstrings_plural_gen.ts dope/web/ts/i18nstrings_types_gen.ts dope/web/ts/i18nstrings_ru_gen.ts" \
                  "dopeuikit ./palette assets/core.css palette/sets_gen.go ../dope/dope/web/assets/static/styles.css ../xy/web/ts/palette_gen.ts" \
                  "dope ./dope/web/ui dope/web/ui/tags_gen.go" \
                  "xy ./internal/ui internal/ui/tags_gen.go" \
                  "qy ./qy/web/ui qy/web/ui/tags_gen.go" \
                  "chgksuite ./fsource web/ts/markers_gen.ts" \
                  "chgksuite ./cardkind web/ts/cardkind_gen.ts"; do
      set -- $target
      module=$1 gentarget=$2
      shift 2
      for f in "$@"; do cp "$module/$f" "$tmp/$(echo "$f" | tr / _)"; done
      (cd "$module" && go generate "$gentarget")
      for f in "$@"; do
        if ! diff -q "$tmp/$(echo "$f" | tr / _)" "$module/$f" >/dev/null; then
          echo "$module/$f is stale w.r.t. its source: run 'go generate $gentarget' in $module/" >&2
          diff "$tmp/$(echo "$f" | tr / _)" "$module/$f" >&2 || true
          rc=1
        fi
      done
    done
    exit $rc

pre-commit-uikit: fmt-uikit vet-uikit tidy-check-uikit generate-check test-uikit
