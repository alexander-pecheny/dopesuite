package dopeserver

import (
	"io/fs"
	"net/http"
	"strings"

	kit "code.pecheny.me/pecheny/dopesuite/dopeuikit/kit"

	"dope/dope/domain/games"
	dopeui "dope/dope/web/ui"
	dopestrings "dope/i18nstrings"
)

// serveCompiledPage serves a DSL-authored shell (e.g. the login page) through the
// same writeAppHTML pipeline as the other app shells: asset URLs get the
// "?v=<hash>" cache-buster and the shell stays no-cache.
func (s *server) serveCompiledPage(path string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		body, err := s.pageBytes(path)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		s.writeAppHTML(w, r, body)
	}
}

// handleLogin serves the shared login page. Someone sent here from a page of
// ours arrives as /login?next=<path> and has to land back there afterwards, so
// that case compiles a copy carrying its own destination (the shared page reads
// it off data-login-redirect); everything else gets the cached page, whose
// destination is the home page. `next` is attacker input, and kit.SafeLoginRedirect is
// the rule that keeps it from turning /login into an open redirect.
func (s *server) handleLogin(w http.ResponseWriter, r *http.Request) {
	next := kit.SafeLoginRedirect(r.URL.Query().Get("next"))
	if next == "" {
		s.serveCompiledPage("static/login.html")(w, r)
		return
	}
	body, err := dopeui.Compile("ui/login.dopeui", kit.LoginPage(dopestrings.Default.Server.Login.Title(), next))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	s.writeAppHTML(w, r, body)
}

// pageSources maps a served HTML shell path to its .dopeui source. These
// pages are authored in the constrained UI DSL (dope/web/assets/ui) and compiled
// to HTML — at startup in embed mode, per request in disk/dev mode. Their
// compiled bytes feed the existing init-splice + versionAssetRefs pipeline
// unchanged; everything else is read from the asset FS verbatim. A game page
// is the one its format's Definition names (static/<name>.html from
// ui/<name>.dopeui), so a new format's page needs no line here.
var pageSources = func() map[string]string {
	out := map[string]string{
		"static/login.html": "ui/login.dopeui",
		// The gallery renders every shared table and the Grid from fixtures —
		// the skin sheet the verify matrix shoots. Dev mode only (see main.go).
		"static/gallery.html": "ui/gallery.dopeui",
	}
	for _, d := range games.All() {
		name := strings.TrimSuffix(strings.TrimPrefix(d.Page, "static/"), ".html")
		out[d.Page] = "ui/" + name + ".dopeui"
	}
	return out
}()

// pageBytes returns the HTML for a shell path: the compiled .dopeui page for the
// DSL-authored shells (cached in embed mode, recompiled per request in disk
// mode), else the raw asset bytes.
func (s *server) pageBytes(path string) ([]byte, error) {
	if src, ok := pageSources[path]; ok {
		return s.pageSet().Bytes(src)
	}
	return fs.ReadFile(s.eng.Assets, path)
}

// pageSet is built on first use from the engine's asset source, so a test that
// only sets eng.Assets compiles pages the same way the server does.
func (s *server) pageSet() *kit.PageSet {
	s.pagesOnce.Do(func() {
		s.pages = kit.NewPageSet(s.eng.Assets, s.eng.AssetNoCache, dopeui.Compile).
			Provide("ui/login.dopeui", kit.LoginPage(dopestrings.Default.Server.Login.Title(), "/"))
	})
	return s.pages
}

// warmPageCache compiles every DSL page up front in embed mode so a broken page
// fails at startup, not on a request. No-op in disk mode (recompiles per request).
func (s *server) warmPageCache() error {
	srcs := make([]string, 0, len(pageSources))
	for _, src := range pageSources {
		srcs = append(srcs, src)
	}
	return s.pageSet().Warm(srcs...)
}
