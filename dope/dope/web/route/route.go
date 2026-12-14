// Package route is the one dispatcher behind dope's routers. A Table holds
// routes as data — a Go 1.22 mux pattern, the access the route asks of its
// caller, the handler — and resolves what every handler used to resolve by
// hand: the fest and game named in the path, the session, the caller's role on
// the fest, the numbering guard. A handler takes the resolved Scope and returns
// an error; the dispatcher writes it, so a status is decided in one place.
package route

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"

	"dope/dope/domain/core"
	"dope/dope/domain/numbering"
	"dope/dope/platform/roles"
	"dope/dope/storage/festaccess"
	"dope/dope/storage/store"
	dopestrings "dope/i18nstrings"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
	"code.pecheny.me/pecheny/dopesuite/dopecore/idstr"
	"code.pecheny.me/pecheny/dopesuite/dopecore/sameorigin"
	"code.pecheny.me/pecheny/dopesuite/dopecore/session"
)

// Access is what a route asks of its caller, from nothing to the fest's creator.
// Read is the viewer rule: a public fest, any role on it, or its link for
// viewers. PublicFest is the viewer page rule: the fest itself must be public.
// Member is the host-page baseline: a session and an organizer's role.
type Access struct {
	level    level
	numbered bool
	sheets   bool
	jury     bool
}

type level int

const (
	levelPublic level = iota
	levelSession
	levelPublicFest
	levelRead
	levelMember
	levelEditor
	levelRoster
	levelManager
	levelCreator
)

var (
	Public     = Access{level: levelPublic}
	Session    = Access{level: levelSession}
	PublicFest = Access{level: levelPublicFest}
	Read       = Access{level: levelRead}
	Member     = Access{level: levelMember}
	Editor     = Access{level: levelEditor}
	Manager    = Access{level: levelManager}
	// Roster is the fest's teams and numbers: an admin's, or a host's limited
	// to venues, for those venues' teams (ADR-0032). The handler keeps to
	// Scope.Venues.
	Roster  = Access{level: levelRoster}
	Creator = Access{level: levelCreator}
)

// Numbered adds the numbering guard (CONTEXT.md): the route's Game must have
// every Participant numbered before the write is allowed (409 otherwise).
func (a Access) Numbered() Access { a.numbered = true; return a }

// Sheets lets a host limited to venues write a Game of the whole synch fest,
// in the sheets of their venues alone (ADR-0033): the handler keeps to
// Scope.SheetVenues.
func (a Access) Sheets() Access { a.sheets = true; return a }

// Jury lets in, besides those the level admits, whoever may rule on the
// Game's contested answers (festaccess.MayJudgeGame).
func (a Access) Jury() Access { a.jury = true; return a }

// Scope is what the dispatcher resolved before calling the handler. GameID is
// 0 on routes without a {game} segment; User is zero-valued without a session.
type Scope struct {
	FestID, GameID int64
	User           session.User
	HasUser        bool
	Role           string
	// Venues are the venues whose teams a Roster route may touch, unless
	// AllVenues: every team of the fest.
	Venues    []int64
	AllVenues bool
	// SheetVenues, when set, are the only venues whose sheets a Sheets route
	// may write in a Game of the whole fest.
	SheetVenues []int64
}

// ErrOtherVenue refuses a Roster route a team or venue outside Scope.Venues.
var ErrOtherVenue = Forbid(dopestrings.Default.Route.Guard.OtherVenue())

// MayEditVenue says whether a Roster route may touch the teams of this venue;
// venue 0 is the teams on none, which only an admin edits.
func (sc Scope) MayEditVenue(venueID int64) bool {
	return sc.AllVenues || venueID > 0 && slices.Contains(sc.Venues, venueID)
}

// Fest is the Scope as the rest of the server names it.
func (sc Scope) Fest() core.FestScope { return core.FestScope{FestID: sc.FestID, GameID: sc.GameID} }

// Handler serves one route. An error it returns is written by the dispatcher —
// a *Status as its status and text, sql.ErrNoRows as 404, anything else as 500.
type Handler func(w http.ResponseWriter, r *http.Request, sc Scope) error

// Denial is why the dispatcher refused a request before the handler ran.
type Denial int

const (
	NoSession  Denial = iota + 1
	NoRole            // a session, but no role on the fest
	Forbidden         // a role, but not the one the route asks
	NotPublic         // a viewer page on a fest that is not public
	Unnumbered        // the numbering guard
	NoFest
	NoGame
)

// Table is a set of routes sharing one denial policy. Deny writes the refusal;
// nil means DenyAPI.
type Table struct {
	Eng  *core.Engine
	Mux  *http.ServeMux
	Deny func(w http.ResponseWriter, r *http.Request, d Denial)
}

func New(eng *core.Engine, deny func(w http.ResponseWriter, r *http.Request, d Denial)) *Table {
	if deny == nil {
		deny = DenyAPI
	}
	return &Table{Eng: eng, Mux: http.NewServeMux(), Deny: deny}
}

// Handle registers pattern (a mux pattern; {fest} and {game} are resolved,
// {rest...} is left to the handler) with its access and handler.
func (t *Table) Handle(pattern string, access Access, h Handler) {
	t.Mux.HandleFunc(pattern, t.serve(strings.Contains(pattern, "{fest}"), strings.Contains(pattern, "{game}"), access, h))
}

// Serve is the dispatcher as a plain handler, for a route whose fest is not in
// the path (or none): the access check, then h, then its error.
func (t *Table) Serve(access Access, h Handler) http.HandlerFunc {
	return t.serve(false, false, access, h)
}

func (t *Table) serve(hasFest, hasGame bool, access Access, h Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !SameOriginUnsafe(w, r) {
			return
		}
		var sc Scope
		var err error
		if hasFest {
			if sc.FestID, err = store.ResolveFestID(r.Context(), t.Eng.DB, r.PathValue("fest")); err != nil || sc.FestID <= 0 {
				t.refuse(w, r, err, NoFest)
				return
			}
		}
		if hasGame {
			if sc.GameID, err = ResolveGameID(r.Context(), t.Eng.DB, sc.FestID, r.PathValue("game")); err != nil || sc.GameID <= 0 {
				t.refuse(w, r, err, NoGame)
				return
			}
		}
		if d, err := t.admit(w, r, access, &sc); err != nil {
			WriteError(w, r, err)
			return
		} else if d != 0 {
			t.Deny(w, r, d)
			return
		}
		if err := h(w, r, sc); err != nil {
			WriteError(w, r, err)
		}
	}
}

// Admit runs the access check for a request whose fest is not in the path (the
// SSE endpoints name it in the query). It writes the refusal itself and
// reports whether the handler may proceed.
func (t *Table) Admit(w http.ResponseWriter, r *http.Request, access Access, festID, gameID int64) (Scope, bool) {
	sc := Scope{FestID: festID, GameID: gameID}
	d, err := t.admit(w, r, access, &sc)
	if err != nil {
		WriteError(w, r, err)
		return sc, false
	}
	if d != 0 {
		t.Deny(w, r, d)
		return sc, false
	}
	return sc, true
}

func (t *Table) refuse(w http.ResponseWriter, r *http.Request, err error, d Denial) {
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		WriteError(w, r, err)
		return
	}
	t.Deny(w, r, d)
}

// admit resolves the session and the role as far as the access needs, and
// answers the first reason to refuse. w is only for the cookie a followed
// viewer link leaves.
func (t *Table) admit(w http.ResponseWriter, r *http.Request, access Access, sc *Scope) (Denial, error) {
	ctx := r.Context()
	if access.level >= levelSession && access.level != levelPublicFest {
		sc.User, sc.HasUser = t.Eng.LookupSession(r)
	}
	switch access.level {
	case levelPublic:
	case levelSession:
		if !sc.HasUser {
			return NoSession, nil
		}
	case levelPublicFest:
		exists, public, err := festVisibility(ctx, t.Eng.DB, sc.FestID)
		if err != nil {
			return 0, err
		}
		if !exists {
			return NoFest, nil
		}
		if !public {
			return NotPublic, nil
		}
	case levelRead:
		exists, public, err := festVisibility(ctx, t.Eng.DB, sc.FestID)
		if err != nil {
			return 0, err
		}
		if !exists {
			return NoFest, nil
		}
		if public {
			break
		}
		// A private fest is invisible to anyone without a role on it or its
		// link for viewers.
		if sc.HasUser {
			if sc.Role, err = festaccess.FestUserRoleFromQuery(ctx, t.Eng.DB, sc.FestID, sc.User.UserID); err != nil {
				return 0, err
			}
		}
		if sc.Role == "" {
			if ok, err := HoldsViewLink(w, r, t.Eng.DB, sc.FestID); err != nil || !ok {
				return NoFest, err
			}
		}
	default:
		if !sc.HasUser {
			return NoSession, nil
		}
		var err error
		if sc.Role, err = festaccess.FestUserRoleFromQuery(ctx, t.Eng.DB, sc.FestID, sc.User.UserID); err != nil {
			return 0, err
		}
		allow := allowed(access.level, sc.Role)
		if access.level == levelRoster {
			if sc.Venues, sc.AllVenues, err = festaccess.RosterVenues(ctx, t.Eng.DB, sc.FestID, sc.User.UserID, sc.Role); err != nil {
				return 0, err
			}
			allow = sc.AllVenues || len(sc.Venues) > 0
		}
		// A Game's tables are its hosts': a host an admin limited to other
		// Games may look at this one but not write to it.
		if allow && access.level == levelEditor && sc.GameID > 0 {
			if allow, err = festaccess.MayRunGame(ctx, t.Eng.DB, sc.FestID, sc.GameID, sc.User.UserID, sc.Role); err != nil {
				return 0, err
			}
			if !allow && access.sheets {
				if sc.SheetVenues, err = SheetVenues(ctx, t.Eng.DB, *sc); err != nil {
					return 0, err
				}
				allow = len(sc.SheetVenues) > 0
			}
		}
		if !allow && access.jury && sc.GameID > 0 {
			if allow, err = festaccess.MayJudgeGame(ctx, t.Eng.DB, sc.FestID, sc.GameID, sc.User.UserID, sc.Role); err != nil {
				return 0, err
			}
		}
		if !allow {
			exists, _, err := festVisibility(ctx, t.Eng.DB, sc.FestID)
			if err != nil {
				return 0, err
			}
			if !exists {
				return NoFest, nil
			}
			if sc.Role == "" {
				return NoRole, nil
			}
			return Forbidden, nil
		}
	}
	if access.numbered {
		blocked, err := numbering.GameHasUnnumbered(ctx, t.Eng.DB, sc.FestID, sc.GameID)
		if err != nil {
			return 0, err
		}
		if blocked {
			return Unnumbered, nil
		}
	}
	return 0, nil
}

func allowed(l level, role string) bool {
	switch l {
	case levelMember:
		return roles.IsOrganizer(role)
	case levelEditor:
		return roles.CanEditGameTables(role)
	case levelManager:
		return roles.CanManageFest(role)
	case levelCreator:
		return roles.CanDeleteFest(role)
	}
	return true
}

// ErrUnnumbered is the numbering guard's refusal, in the host's words.
var ErrUnnumbered = errors.New(dopestrings.Default.Route.Guard.Unnumbered())

// DenyAPI is the API tables' policy: no session is 401, no role or the wrong
// one 403, the numbering guard 409, and a missing fest or game — or a private
// fest to an outsider — 404.
func DenyAPI(w http.ResponseWriter, r *http.Request, d Denial) {
	switch d {
	case NoSession:
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	case NoRole, Forbidden:
		http.Error(w, "forbidden", http.StatusForbidden)
	case Unnumbered:
		http.Error(w, ErrUnnumbered.Error(), http.StatusConflict)
	default:
		http.NotFound(w, r)
	}
}

func festVisibility(ctx context.Context, db *sql.DB, festID int64) (exists, public bool, err error) {
	if db == nil {
		return false, false, nil
	}
	var isPublic int
	err = db.QueryRowContext(ctx, `select is_public from fests where id = ?`, festID).Scan(&isPublic)
	if errors.Is(err, sql.ErrNoRows) {
		return false, false, nil
	}
	if err != nil {
		return false, false, err
	}
	return true, isPublic == 1, nil
}

// viewLinkParam is the query parameter that carries a fest's link for viewers.
const viewLinkParam = "token"

// viewLinkMaxAge is how long, in seconds, a followed link keeps opening the fest
// without the parameter: a year.
const viewLinkMaxAge = 365 * 24 * 60 * 60

// ViewLinkQuery is what a fest's address takes to become its link for viewers.
func ViewLinkQuery(token string) string {
	return "?" + url.Values{viewLinkParam: {token}}.Encode()
}

func viewLinkCookie(festID int64) string { return "dope_view_" + idstr.Format(festID) }

// HoldsViewLink says the request came by the fest's link for viewers: the
// fest's view_token in the query, or in the cookie a followed link leaves so
// that the fest's other pages, its API and its stream open too. A new link
// leaves the old cookies opening nothing.
func HoldsViewLink(w http.ResponseWriter, r *http.Request, db *sql.DB, festID int64) (bool, error) {
	var token sql.NullString
	err := db.QueryRowContext(r.Context(), `select view_token from fests where id = ?`, festID).Scan(&token)
	if errors.Is(err, sql.ErrNoRows) || err == nil && token.String == "" {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	matches := func(s string) bool { return subtle.ConstantTimeCompare([]byte(s), []byte(token.String)) == 1 }
	if matches(r.URL.Query().Get(viewLinkParam)) {
		http.SetCookie(w, &http.Cookie{Name: viewLinkCookie(festID), Value: token.String, Path: "/", MaxAge: viewLinkMaxAge,
			HttpOnly: true, Secure: session.SecureCookies(), SameSite: http.SameSiteLaxMode})
		return true, nil
	}
	c, err := r.Cookie(viewLinkCookie(festID))
	return err == nil && matches(c.Value), nil
}

// ResolveGameID accepts a positive integer (the game id) or a slug and returns
// the numeric game id within the fest; sql.ErrNoRows when absent.
func ResolveGameID(ctx context.Context, q store.Queryer, festID int64, ref string) (int64, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return 0, sql.ErrNoRows
	}
	if id, err := idstr.Parse(ref); err == nil && id > 0 {
		var found int64
		if err := q.QueryRowContext(ctx, `select id from games where id = ? and fest_id = ?`, id, festID).Scan(&found); err != nil {
			return 0, err
		}
		return found, nil
	}
	var id int64
	if err := q.QueryRowContext(ctx, `select id from games where fest_id = ? and slug = ?`, festID, ref).Scan(&id); err != nil {
		return 0, err
	}
	return id, nil
}

// Lengths of a game page path: game/{id}/{tab} and game/{id}/{tab}/{code}.
const (
	gameTabPathLen  = 3
	gameItemPathLen = 4
)

// GamePagePath says whether parts (after the fest: "game", the game ref, then
// the view) name a game page: the game itself; venues, stats, roster,
// entrants and seed-import; matches/{code} and stage/{code}. The page itself
// shows a tab only to whoever may see it.
func GamePagePath(parts []string) bool {
	if len(parts) < 2 || parts[0] != "game" || parts[1] == "" {
		return false
	}
	if len(parts) == 2 {
		return true
	}
	switch parts[2] {
	case "venues", "stats", "roster", "entrants", "seed-import":
		return len(parts) == gameTabPathLen
	case "matches", "stage":
		return len(parts) == gameItemPathLen && parts[3] != ""
	}
	return false
}

// GamePageTarget says where an old sub-path of a game page lands, now that
// every game page keeps its tab in the hash (ADR-0028): a tab is the hash, a
// bout is the hash's anchor (#@A, its letter or code), which the page opens on
// its tab and scrolls to. ok is false for the game page itself, which needs no
// redirect.
func GamePageTarget(parts []string) (suffix string, ok bool) {
	if len(parts) <= gameTabPathLen-1 {
		return "", false
	}
	switch parts[2] {
	case "venues", "stats", "roster":
		return "#" + parts[2], true
	case "entrants", "seed-import":
		return "#entrants", true
	case "stage":
		return "#stage:" + url.PathEscape(parts[gameItemPathLen-1]), true
	case "matches":
		return "#@" + url.PathEscape(parts[gameItemPathLen-1]), true
	}
	return "", false
}

// RedirectToGamePage sends an old game sub-path (GamePageTarget) to the game
// page under prefix ("/fest/x"), keeping the lockdown's
// /static handle.
func RedirectToGamePage(w http.ResponseWriter, r *http.Request, prefix string, parts []string, static bool) bool {
	suffix, ok := GamePageTarget(parts)
	if !ok {
		return false
	}
	target := prefix + "/game/" + url.PathEscape(parts[1]) + "/"
	if static {
		target += "static"
	}
	http.Redirect(w, r, target+suffix, http.StatusFound)
	return true
}

// ---- the response vocabulary ----

// Status is an error that knows its HTTP status.
type Status struct {
	Code int
	Msg  string
}

func (e *Status) Error() string { return e.Msg }

func Statusf(code int, format string, args ...any) error {
	return &Status{Code: code, Msg: fmt.Sprintf(format, args...)}
}
func BadRequest(msg string) error   { return &Status{Code: http.StatusBadRequest, Msg: msg} }
func Unauthorized(msg string) error { return &Status{Code: http.StatusUnauthorized, Msg: msg} }
func Conflict(msg string) error     { return &Status{Code: http.StatusConflict, Msg: msg} }
func Forbid(msg string) error       { return &Status{Code: http.StatusForbidden, Msg: msg} }

// JSONStatus is a refusal that answers with a JSON body under its own status,
// for a caller that has to act on the details: the rating import's conflict
// lists the teams to merge or drop.
type JSONStatus struct {
	Code int
	Body any
}

func (e *JSONStatus) Error() string { return http.StatusText(e.Code) }

// NotFound is the handler's 404; sql.ErrNoRows from a lookup reads the same.
var NotFound = &Status{Code: http.StatusNotFound, Msg: "not found"}

// WriteError writes err: a *Status as itself, a UserError as a 400 carrying
// its message (written for the person who caused it), sql.ErrNoRows as 404,
// and the rest as one generic line over a log entry (root docs/adr/0006 —
// the edge shows only what a person may read).
func WriteError(w http.ResponseWriter, r *http.Request, err error) {
	var st *Status
	var js *JSONStatus
	switch {
	case errors.As(err, &js):
		writeJSONStatus(w, js)
	case errors.As(err, &st):
		if st.Code == http.StatusNotFound {
			http.NotFound(w, r)
			return
		}
		http.Error(w, st.Msg, st.Code)
	case errors.Is(err, sql.ErrNoRows):
		http.NotFound(w, r)
	default:
		msg, forUser := corei18n.Reveal(err, dopestrings.Default.Server.Error.Internal())
		code := http.StatusInternalServerError
		if forUser {
			code = http.StatusBadRequest
		}
		http.Error(w, msg, code)
	}
}

func writeJSONStatus(w http.ResponseWriter, js *JSONStatus) {
	data, err := json.Marshal(js.Body)
	if err != nil {
		http.Error(w, dopestrings.Default.Server.Error.Internal(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(js.Code)
	_, _ = w.Write(data)
}

// BadUser maps a request failure to a 400: a UserError's message verbatim
// (it was written for the person who caused the failure), anything else one
// generic line over a log entry (root docs/adr/0006).
func BadUser(err error) error {
	msg, _ := corei18n.Reveal(err, dopestrings.Default.Server.Error.BadRequest())
	return BadRequest(msg)
}

// JSON writes v as the response body.
func JSON(w http.ResponseWriter, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return JSONBytes(w, data)
}

// JSONBytes writes already-encoded JSON.
func JSONBytes(w http.ResponseWriter, data []byte) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, err := w.Write(data)
	return err
}

// DecodeJSON reads the body into v; a malformed body is a 400 "bad json".
func DecodeJSON(r *http.Request, v any) error {
	defer r.Body.Close()
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		return BadRequest("bad json")
	}
	return nil
}

// ---- same-origin ----

// TrustedOriginHostsEnv names extra hosts whose Origin is accepted on unsafe
// methods (a staging front in front of the app).
const TrustedOriginHostsEnv = "DOPE_TRUSTED_ORIGIN_HOSTS"

// SameOriginUnsafe is the CSRF check every unsafe request passes
// (dopecore/sameorigin): SameSite=Lax on the cookie is the primary defence,
// this refuses a cross-origin form submit outright. Writes 403 and returns
// false when it fails.
func SameOriginUnsafe(w http.ResponseWriter, r *http.Request) bool {
	return sameorigin.Guard(w, r, os.Getenv(TrustedOriginHostsEnv))
}

// ViewerPreview says a host asked to see a page as a viewer does (?viewer=1):
// the page leaves out everything only a host sees.
func ViewerPreview(r *http.Request) bool {
	return r.URL.Query().Get("viewer") == "1"
}
