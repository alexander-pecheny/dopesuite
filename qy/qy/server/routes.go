package qyserver

import (
	"net/http"
	"strings"

	"qy/qy/web/route"
)

// routes is the whole table: what Main serves and what the HTTP tests hit.
// Every row states the access it asks of its caller; whether somebody sits on
// a jury depends on the year, so those handlers ask for themselves.
func routes(s *server) *http.ServeMux {
	mux := http.NewServeMux()
	deps := route.Deps{Session: s.lookupSession, IsAdmin: s.isAdmin, WriteError: writeAPIError}
	api := route.New(mux, deps, route.DenyAPI)
	pageDeps := deps
	pageDeps.WriteError = s.writePageError
	pages := route.New(mux, pageDeps, route.DenyPage)

	// ---- auth ----
	pages.Handle("GET /login", route.Public, s.handleLogin)
	api.Handle("GET /api/auth/methods", route.Public, s.handleLoginMethods)
	api.Handle("POST /api/auth/tg/start", route.Public, s.handleTgStart)
	api.Handle("GET /api/auth/tg/status", route.Public, s.handleTgStatus)
	api.Handle("POST /api/auth/tg/claim", route.Public, s.handleTgClaim)
	api.Handle("POST /api/auth/login-password", route.Public, s.handleLoginPassword)
	api.Handle("GET /api/auth/me", route.LoggedIn, s.handleMe)
	api.Handle("POST /api/auth/logout", route.LoggedIn, s.handleLogout)
	pages.Handle("GET /profile", route.LoggedIn, s.handleProfilePage)
	pages.Handle("POST /profile", route.LoggedIn, s.handleProfileSave)
	pages.Handle("POST /logout", route.LoggedIn, s.handleLogoutForm)

	// ---- the contest ----
	pages.Handle("POST /{year}/nominate", route.LoggedIn, s.handleNominate)
	pages.Handle("GET /nominate", route.Public, s.handleOldNominate)
	pages.Handle("GET /nominate/file/{id}", route.Public, s.handleNominationFile)
	api.Handle("POST /api/nominate/parse", route.LoggedIn, s.handleParseQuestion)
	api.Handle("POST /api/nominate/load", route.LoggedIn, s.handleLoadQuestion)
	api.Handle("POST /api/nominate/preview", route.LoggedIn, s.handlePreviewQuestion)
	api.Handle("POST /api/nominate/check", route.LoggedIn, s.handleCheckQuestion)
	pages.Handle("POST /{year}/vote", route.LoggedIn, s.handleVote)
	pages.Handle("POST /{year}/vote/tiebreak", route.LoggedIn, s.handleTiebreak)
	pages.Handle("POST /{year}/final", route.LoggedIn, s.handleJuryScores)
	pages.Handle("POST /{year}/popular", route.LoggedIn, s.handlePopularVote)

	// ---- admin ----
	pages.Handle("GET /admin", route.Admin, s.handleAdmin)
	pages.Handle("POST /admin/contests", route.Admin, s.handleCreateContest)
	pages.Handle("POST /admin/admins", route.Admin, s.handleAddAdmin)
	pages.Handle("POST /admin/admins/remove", route.Admin, s.handleRemoveAdmin)
	pages.Handle("GET /admin/contest/{year}", route.Admin, s.handleContestPage)
	pages.Handle("POST /admin/contest/{year}/settings", route.Admin, s.handleContestSettings)
	pages.Handle("POST /admin/contest/{year}/jurors", route.Admin, s.handleAddJuror)
	pages.Handle("POST /admin/contest/{year}/jurors/remove", route.Admin, s.handleRemoveJuror)
	pages.Handle("POST /admin/contest/{year}/deal", route.Admin, s.handleDeal)
	pages.Handle("GET /admin/contest/{year}/questions", route.Admin, s.handleQuestionList)
	pages.Handle("GET /admin/contest/{year}/nominations", route.Admin, s.handleNominations)
	pages.Handle("GET /admin/contest/{year}/portions", route.Admin, s.handlePortions)
	pages.Handle("POST /admin/contest/{year}/portions/{k}/check", route.Admin, s.handleCheckPortion)
	pages.Handle("POST /admin/contest/{year}/portions/{k}/uncheck", route.Admin, s.handleUncheckPortion)
	pages.Handle("GET /admin/contest/{year}/stage1", route.Admin, s.handleStage1Report)
	pages.Handle("GET /admin/contest/{year}/votes", route.Admin, s.handleVotesReport)
	pages.Handle("POST /admin/contest/{year}/expert-round/close", route.Admin, s.handleExpertRoundClose)
	pages.Handle("POST /admin/contest/{year}/expert-round/reopen", route.Admin, s.handleExpertRoundReopen)
	pages.Handle("GET /admin/contest/{year}/factcheck", route.Admin, s.handleFactcheckReport)
	pages.Handle("POST /admin/contest/{year}/factcheck/publish", route.Admin, s.handleFactcheckPublish)
	pages.Handle("POST /admin/contest/{year}/factcheck/unpublish", route.Admin, s.handleFactcheckUnpublish)
	pages.Handle("POST /admin/contest/{year}/freeze", route.Admin, s.handleFreeze)
	pages.Handle("POST /admin/contest/{year}/unfreeze", route.Admin, s.handleUnfreeze)
	pages.Handle("GET /admin/contest/{year}/final", route.Admin, s.handleFinalReport)
	pages.Handle("POST /admin/contest/{year}/publish", route.Admin, s.handlePublish)
	pages.Handle("POST /admin/contest/{year}/unpublish", route.Admin, s.handleUnpublish)
	s.questionRoutes(pages)
	pages.Handle("GET /admin/pages", route.Admin, s.handlePageList)
	pages.Handle("GET /admin/pages/edit", route.Admin, s.handlePageEdit)
	pages.Handle("POST /admin/pages/save", route.Admin, s.handlePageSave)
	pages.Handle("POST /admin/pages/delete", route.Admin, s.handlePageDelete)
	pages.Handle("GET /admin/pages/history", route.Admin, s.handlePageHistory)
	pages.Handle("POST /admin/pages/restore", route.Admin, s.handlePageRestore)
	pages.Handle("GET /admin/files", route.Admin, s.handleFiles)
	pages.Handle("POST /admin/files/upload", route.Admin, s.handleFileUpload)
	pages.Handle("POST /admin/files/delete", route.Admin, s.handleFileDelete)
	mux.HandleFunc("GET /admin/create_users", s.handleAdminCreateUsers)
	mux.HandleFunc("POST /admin/create_users", s.handleAdminCreateUsers)

	// ---- static ----
	mux.HandleFunc("GET /static/styles.css", s.assets.ServeStylesheet())
	mux.HandleFunc("GET /static/login.js", s.assets.ServeShared("/static/login.js"))
	mux.HandleFunc("GET /static/menu.js", s.assets.ServeShared("/static/menu.js"))
	mux.Handle("GET /static/fonts/", s.assets.ServeFonts())
	mux.Handle("GET /static/", s.assets.FileServer())

	// ---- everything else is a CMS page, a file, or a year's generated page ----
	// GET /{year}/nominate and the like would clash with GET /static/ in the
	// mux, so a year's pages are picked out of the catch-all here.
	yearPages := map[string]http.HandlerFunc{
		nominatePage:  pages.Serve(route.LoggedIn, s.handleNominatePage),
		votePage:      pages.Serve(route.LoggedIn, s.handleVotePage),
		likedDocxPage: pages.Serve(route.LoggedIn, s.handleLikedDocx),
		finalPage:     pages.Serve(route.LoggedIn, s.handleJuryPage),
		popularPage:   pages.Serve(route.LoggedIn, s.handlePopularPage),
	}
	public := pages.Serve(route.Public, s.handlePublic)
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		// /admin/ is /admin, as a browser's autocomplete often has it. A CMS
		// page lives at its path with the slash, so only the app's own routes
		// lose it.
		if to, ok := withoutSlash(mux, r); ok {
			http.Redirect(w, r, to, http.StatusMovedPermanently)
			return
		}
		if page := yearPageOf(r.URL.Path); page != "" {
			yearPages[page](w, r)
			return
		}
		public(w, r)
	})
	return mux
}

// withoutSlash is the request's address without its trailing slash, when
// that is one of the routes rather than the catch-all.
func withoutSlash(mux *http.ServeMux, r *http.Request) (string, bool) {
	p := strings.TrimRight(r.URL.Path, "/")
	if p == "" || p == r.URL.Path {
		return "", false
	}
	to := *r.URL
	to.Path, to.RawPath = p, ""
	probe := r.Clone(r.Context())
	probe.URL = &to
	if _, pattern := mux.Handler(probe); pattern == "" || pattern == "GET /" {
		return "", false
	}
	return to.RequestURI(), true
}

// questionRoutes are an admin's review of one question: the jury's copy, the
// redactions, merging, the translation and the attached files.
func (s *server) questionRoutes(pages *route.Table) {
	pages.Handle("GET /admin/question/{id}", route.Admin, s.handleQuestionPage)
	pages.Handle("POST /admin/question/{id}", route.Admin, s.handleSaveQuestion)
	pages.Handle("POST /admin/question/{id}/suggestions/{sid}", route.Admin, s.handleSuggestion)
	pages.Handle("POST /admin/question/{id}/merge", route.Admin, s.handleMerge)
	pages.Handle("POST /admin/question/{id}/unmerge", route.Admin, s.handleUnmerge)
	pages.Handle("POST /admin/question/{id}/orig", route.Admin, s.handleSaveOrig)
	pages.Handle("POST /admin/question/{id}/jury-copy", route.Admin, s.handleSaveJuryCopy)
	pages.Handle("POST /admin/question/{id}/reparse", route.Admin, s.handleReparse)
	pages.Handle("POST /admin/question/{id}/rerun", route.Admin, s.handleRerun)
	pages.Handle("POST /admin/question/{id}/lang", route.Admin, s.handleSetLang)
	pages.Handle("POST /admin/question/{id}/translation", route.Admin, s.handleSaveTranslation)
	pages.Handle("POST /admin/question/{id}/factcheck", route.Admin, s.handleSaveFactcheck)
	pages.Handle("POST /admin/question/{id}/retranslate", route.Admin, s.handleRetranslate)
	pages.Handle("POST /admin/question/{id}/files", route.Admin, s.handleAddFile)
	pages.Handle("POST /admin/question/{id}/files/{fid}/remove", route.Admin, s.handleRemoveFile)
}
