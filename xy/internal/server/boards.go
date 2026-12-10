package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	xystrings "xy/i18nstrings"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
	"code.pecheny.me/pecheny/dopesuite/dopecore/idstr"
)

// querier is satisfied by *sql.DB, *sql.Conn, and *sql.Tx.
type querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func unb64(s string) ([]byte, error) { return base64.StdEncoding.DecodeString(s) }

// pathInt reads an int64 path value, writing 400 on failure.
func pathInt(w http.ResponseWriter, r *http.Request, name string) (int64, bool) {
	v, err := idstr.Parse(r.PathValue(name))
	if err != nil {
		httpError(w, http.StatusBadRequest, "bad "+name)
		return 0, false
	}
	return v, true
}

// boardRole returns the caller's role on a board, or an appError (403/404).
func boardRole(ctx context.Context, q querier, boardID, userID int64) (string, error) {
	str := xystrings.Default
	var deleted sql.NullString
	if err := q.QueryRowContext(ctx, `select deleted_at from boards where id = ?`, boardID).Scan(&deleted); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", errNotFound(str.Server.Board.NotFound())
		}
		return "", err
	}
	if deleted.Valid {
		return "", errNotFound(str.Server.Board.Deleted())
	}
	var role string
	err := q.QueryRowContext(ctx, `select role from board_members where board_id = ? and user_id = ?`, boardID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", errForbidden(str.Server.Board.NoAccess())
	}
	if err != nil {
		return "", err
	}
	return role, nil
}

// requireBoard resolves the user + their role on the board path param, or writes
// an error response and returns ok=false.
func (s *server) requireBoard(w http.ResponseWriter, r *http.Request, paramName string) (userID, boardID int64, role string, ok bool) {
	u, authed := s.requireUser(w, r)
	if !authed {
		return 0, 0, "", false
	}
	bid, okp := pathInt(w, r, paramName)
	if !okp {
		return 0, 0, "", false
	}
	role, err := boardRole(r.Context(), s.db, bid, u.UserID)
	if handleErr(w, err) {
		return 0, 0, "", false
	}
	return u.UserID, bid, role, true
}

// ---- wire types ----

type boardSummary struct {
	ID            int64   `json:"id"`
	Name          string  `json:"name"`
	Role          string  `json:"role"`
	CreatedAt     string  `json:"created_at"`
	UpdatedAt     string  `json:"updated_at"`
	LastVisitedAt *string `json:"last_visited_at"` // nil = never visited on record
	Unread        bool    `json:"unread"`          // any card has an unread change by another member
	// UnreadMentions: some unread comment mentions the caller (or replies to
	// them) — the red rung of the same ladder.
	UnreadMentions bool `json:"unread_mentions"`
	// Creator is who made the board, and is set only when that is somebody else:
	// it is what tells a board shared with the caller from one of their own.
	Creator string `json:"creator,omitempty"`
}

func (s *server) handleListBoards(w http.ResponseWriter, r *http.Request) {
	u, ok := s.requireUser(w, r)
	if !ok {
		return
	}
	// Order by the caller's own last visit (most recent first; never-visited
	// boards fall back to update time). `unread` aggregates the per-card unread
	// predicate (see the board snapshot / activity feed) across the whole board.
	rows, err := s.db.QueryContext(r.Context(), `
select b.id, b.name, m.role, b.created_at, b.updated_at, m.last_visited_at,
  case when b.owner_user_id = m.user_id then '' else coalesce(o.username, o.telegram_username, '') end as creator,
  exists(select 1 `+sqlEventsOfOthers+` and e.board_id = b.id and `+sqlUnread+`)
    or exists(select 1 `+sqlCardEventsOfOthers+` and ce.board_id = b.id and `+sqlUnreadCardEvent+`) as unread,
  exists(select 1 `+sqlEventsOfOthers+` and e.board_id = b.id and `+sqlUnreadComment+` and `+sqlMention("m.user_id")+`) as unread_mentions
from boards b join board_members m on m.board_id = b.id
left join users o on o.id = b.owner_user_id
where m.user_id = ? and b.deleted_at is null
order by m.last_visited_at is null, m.last_visited_at desc, b.updated_at desc`, u.UserID, u.UserID, u.UserID, u.UserID, u.UserID, u.UserID, u.UserID)
	if handleErr(w, err) {
		return
	}
	defer rows.Close()
	out := []boardSummary{}
	for rows.Next() {
		var b boardSummary
		var name sql.NullString
		var lastVisited sql.NullString
		var unread, unreadMentions int
		if err := rows.Scan(&b.ID, &name, &b.Role, &b.CreatedAt, &b.UpdatedAt, &lastVisited, &b.Creator, &unread, &unreadMentions); handleErr(w, err) {
			return
		}
		b.Name = name.String
		if lastVisited.Valid {
			b.LastVisitedAt = &lastVisited.String
		}
		b.Unread = unread == 1
		b.UnreadMentions = unreadMentions == 1
		out = append(out, b)
	}
	writeJSON(w, out)
}

// handleBoardVisit stamps the caller's last-visit time for a board (used to
// order the board list). Fire-and-forget from the client on board open;
// online-only best-effort, like read-marking.
func (s *server) handleBoardVisit(w http.ResponseWriter, r *http.Request) {
	uid, bid, _, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	err := s.withWriteTx(r.Context(), "board-visit", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `update board_members set last_visited_at = ? where board_id = ? and user_id = ?`,
			rfc3339(time.Now()), bid, uid)
		return err
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type createBoardRequest struct {
	Name        string `json:"name"` // plaintext; the board's data (lists/cards/…) is still encrypted
	KDFSalt     string `json:"kdf_salt"`
	KDFParams   string `json:"kdf_params"`
	WrappedKey  string `json:"wrapped_key"`
	VerifyToken string `json:"verify_token"`
}

func (s *server) handleCreateBoard(w http.ResponseWriter, r *http.Request) {
	u, ok := s.requireUser(w, r)
	if !ok {
		return
	}
	var req createBoardRequest
	if !readJSON(w, r, &req) {
		return
	}
	salt, err2 := unb64(req.KDFSalt)
	wrapped, err3 := unb64(req.WrappedKey)
	verify, err4 := unb64(req.VerifyToken)
	if strings.TrimSpace(req.Name) == "" || err2 != nil || err3 != nil || err4 != nil || !s.validKeymeta(req.KDFParams, salt, wrapped, verify) {
		httpError(w, http.StatusBadRequest, "invalid board fields")
		return
	}
	now := time.Now()
	var boardID int64
	err := s.withWriteTx(r.Context(), "create-board", func(ctx context.Context, tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
insert into boards(owner_user_id, name, kdf_salt, kdf_params, wrapped_key, verify_token, created_at, updated_at)
values(?, ?, ?, ?, ?, ?, ?, ?)`,
			u.UserID, req.Name, salt, req.KDFParams, wrapped, verify, rfc3339(now), rfc3339(now))
		if err != nil {
			return err
		}
		boardID, err = res.LastInsertId()
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `insert into board_members(board_id, user_id, role) values(?, ?, 'owner')`, boardID, u.UserID)
		return err
	})
	if handleErr(w, err) {
		return
	}
	writeJSON(w, map[string]any{"id": boardID})
}

// boardSnapshot is the single-fetch board payload the UI bootstraps from.
type boardSnapshot struct {
	ID int64 `json:"id"`
	// Rev is the board's revision this snapshot was read at (ADR-0023). The
	// client sends it back as ?since= to get only what changed after it.
	Rev int64 `json:"rev"`
	// Since is set on a delta: the rev it starts from. Cards then holds only
	// the cards changed after it, GoneCards the ones deleted, and CardLabels,
	// CardSessions and Votes only the rows of the changed cards. Everything
	// else is complete, as in a full snapshot.
	Since     *int64     `json:"since,omitempty"`
	GoneCards []int64    `json:"gone_cards,omitempty"`
	Name      string     `json:"name"`
	Role      string     `json:"role"`
	Lists     []listDTO  `json:"lists"`
	Groups    []groupDTO `json:"groups"`
	Cards     []cardDTO  `json:"cards"`
	Labels    []labelDTO `json:"labels"`
	// Fonts is the board's live Font Families (ADR-0025), metadata only; a
	// Family's zip is fetched when a picture needs it.
	Fonts      []fontFamilyDTO `json:"fonts"`
	Sessions   []sessionDTO    `json:"sessions"`
	CardLabels []cardLabelDTO  `json:"card_labels"`
	// CardSessions is the Playings — one row per (card, session), the same shape
	// as CardLabels because both mirror their table. What the Seen column reads.
	CardSessions []cardSessionDTO `json:"card_sessions"`
	// TourTesters is each tour's Declaration: which sessions its questions-tested
	// line names. A tour with none falls back to the custom.
	TourTesters []tourTesterDTO `json:"tour_testers"`
	// TourDeclarations is the same thing since v26, naming people rather than
	// sessions. A tour with a row here ignores its tour_testers rows.
	TourDeclarations []tourDeclarationDTO `json:"tour_declarations"`
	Unread           map[string]unreadDTO `json:"unread"`
	// CommentCounts is each card's live comments, the number its corner shows;
	// a card with none is left out. Sent whole with every snapshot, a delta
	// too, like Unread: a comment does not move its card's rev.
	CommentCounts map[string]int `json:"comment_counts"`
	// Sizes is the CALLER's display layout ({boardW,listW,cardLines}) — a per-user,
	// all-boards preference (users.sizes, plaintext JSON; see schema v9), delivered
	// here alongside the snapshot's other caller-specific fields (role, unread) so
	// the board renders at the user's sizes without a second fetch. Omitted when
	// never set — the client then uses its defaults. Written via POST /api/auth/sizes.
	Sizes json.RawMessage `json:"sizes,omitempty"`
	// DefaultAuthor is the caller's pre-fill for new question cards
	// (users.default_author), delivered like Sizes so the card editor works
	// offline from the cached snapshot.
	DefaultAuthor string `json:"default_author,omitempty"`
	// CardTitle is the caller's card-preview mode ("question" / "answer",
	// users.card_title), delivered like Sizes so the board renders previews the
	// reader's way straight from the cached snapshot. A card's alias wins over it.
	CardTitle string `json:"card_title,omitempty"`
	// FeedDefault is the kind of timeline entry an opened card starts on
	// ("all" / "comments" / "edits" / "meta", users.feed_default), delivered like
	// Sizes so a card opened offline still obeys the reader's choice.
	FeedDefault string `json:"feed_default,omitempty"`
	// Timezone is the caller's IANA zone (users.timezone): the default anchor for
	// a new session and the first city of its announce set. AnnounceCities is
	// their saved default set. Both are per-user, delivered like Sizes.
	Timezone       string          `json:"timezone,omitempty"`
	AnnounceCities json.RawMessage `json:"announce_cities,omitempty"`
	// SessionTitleMode is how the reader wants a session's derived name written
	// (issue #8): "date-title" (the default), "title" or "date".
	SessionTitleMode string `json:"session_title_mode,omitempty"`
	// RatingToken is the board's rating site API token, an Envelope (ADR-0021).
	RatingToken *string `json:"rating_token,omitempty"`
	// Settings is the board's own settings, an Envelope of JSON (boardsettings.ts).
	Settings *string `json:"settings,omitempty"`
	// Votes is every vote on the board's appeal cards.
	Votes []voteDTO `json:"votes"`
}

// unreadDTO flags, per card, whether the caller has unread events in either
// bucket (see schema v7 / card_reads). Only cards with at least one true flag
// are included in the snapshot's Unread map.
type unreadDTO struct {
	Content  bool `json:"content"`
	Comments bool `json:"comments"`
	// Mentions: an unread comment mentions the caller (an @ or a reply to
	// them). Always a subset of Comments — the red rung, same watermark.
	Mentions bool `json:"mentions"`
}

func (s *server) handleGetBoard(w http.ResponseWriter, r *http.Request) {
	uid, bid, role, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	ctx := r.Context()
	// One read transaction, so the rev and every row come from the same
	// snapshot of the database.
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if handleErr(w, err) {
		return
	}
	defer func() { _ = tx.Rollback() }()
	var q querier = tx
	rev, err := readBoardRev(ctx, q, bid)
	if handleErr(w, err) {
		return
	}
	since := rev.deltaBase(r.URL.Query())
	snap := boardSnapshot{Rev: rev.rev, ID: bid, Role: role, Lists: []listDTO{}, Groups: []groupDTO{}, Cards: []cardDTO{}, Labels: []labelDTO{}, Fonts: []fontFamilyDTO{}, Sessions: []sessionDTO{}, CardLabels: []cardLabelDTO{}, CardSessions: []cardSessionDTO{}, TourTesters: []tourTesterDTO{}, TourDeclarations: []tourDeclarationDTO{}, Unread: map[string]unreadDTO{}, CommentCounts: map[string]int{}}

	var name sql.NullString
	var token, settings []byte
	if err := q.QueryRowContext(ctx, `select name, rating_token, settings from boards where id = ?`, bid).Scan(&name, &token, &settings); handleErr(w, err) {
		return
	}
	snap.Name = name.String
	snap.RatingToken = optB64(token)
	snap.Settings = optB64(settings)
	votes, err := scanVotes(ctx, q, bid, since)
	if handleErr(w, err) {
		return
	}
	snap.Votes = votes

	// The caller's per-user display prefs (see boardSnapshot.Sizes /
	// .DefaultAuthor), shared across all their boards — keyed on the user, not
	// this board.
	prefs, err := loadUserPrefs(ctx, q, uid)
	if handleErr(w, err) {
		return
	}
	if prefs.Sizes.Valid && prefs.Sizes.String != "" {
		snap.Sizes = json.RawMessage(prefs.Sizes.String)
	}
	if prefs.AnnounceCities.Valid && prefs.AnnounceCities.String != "" {
		snap.AnnounceCities = json.RawMessage(prefs.AnnounceCities.String)
	}
	snap.DefaultAuthor = prefs.DefaultAuthor.String
	snap.CardTitle = prefs.CardTitle.String
	snap.FeedDefault = prefs.FeedDefault.String
	snap.Timezone = prefs.Timezone.String
	snap.SessionTitleMode = prefs.SessionTitleMode.String

	lists, err := scanLists(ctx, q, bid)
	if handleErr(w, err) {
		return
	}
	snap.Lists = lists

	groups, err := scanListGroups(ctx, q, bid)
	if handleErr(w, err) {
		return
	}
	snap.Groups = groups

	if since == fullSnapshot {
		snap.Cards, err = scanCards(ctx, q, bid)
	} else {
		snap.Since = &since
		snap.Cards, snap.GoneCards, err = scanChangedCards(ctx, q, bid, since)
	}
	if handleErr(w, err) {
		return
	}

	labels, err := scanLabels(ctx, q, bid)
	if handleErr(w, err) {
		return
	}
	snap.Labels = labels

	fonts, err := scanFontFamilies(ctx, q, bid)
	if handleErr(w, err) {
		return
	}
	snap.Fonts = fonts

	sessions, err := scanSessions(ctx, q, bid)
	if handleErr(w, err) {
		return
	}
	snap.Sessions = sessions

	clRows, err := q.QueryContext(ctx, `
select cl.card_id, cl.label_id, cl.session_id
from card_labels cl join cards c on c.id = cl.card_id
where c.board_id = ? and c.deleted_at is null and c.rev > ?`, bid, since)
	if handleErr(w, err) {
		return
	}
	defer clRows.Close()
	for clRows.Next() {
		var a cardLabelDTO
		var sessionID sql.NullInt64
		if err := clRows.Scan(&a.CardID, &a.LabelID, &sessionID); handleErr(w, err) {
			return
		}
		if sessionID.Valid {
			a.SessionID = &sessionID.Int64
		}
		snap.CardLabels = append(snap.CardLabels, a)
	}

	ttRows, err := q.QueryContext(ctx,
		`select list_id, group_id, session_id from tour_testers where board_id = ?`, bid)
	if handleErr(w, err) {
		return
	}
	defer ttRows.Close()
	for ttRows.Next() {
		var d tourTesterDTO
		var listID, groupID, sessionID sql.NullInt64
		if err := ttRows.Scan(&listID, &groupID, &sessionID); handleErr(w, err) {
			return
		}
		if sessionID.Valid {
			d.SessionID = &sessionID.Int64
		}
		if listID.Valid {
			d.ListID = &listID.Int64
		}
		if groupID.Valid {
			d.GroupID = &groupID.Int64
		}
		snap.TourTesters = append(snap.TourTesters, d)
	}

	tdRows, err := q.QueryContext(ctx,
		`select list_id, group_id, names from tour_declarations where board_id = ?`, bid)
	if handleErr(w, err) {
		return
	}
	defer tdRows.Close()
	for tdRows.Next() {
		var d tourDeclarationDTO
		var listID, groupID sql.NullInt64
		var names []byte
		if err := tdRows.Scan(&listID, &groupID, &names); handleErr(w, err) {
			return
		}
		d.Names = b64(names)
		if listID.Valid {
			d.ListID = &listID.Int64
		}
		if groupID.Valid {
			d.GroupID = &groupID.Int64
		}
		snap.TourDeclarations = append(snap.TourDeclarations, d)
	}

	csRows, err := q.QueryContext(ctx, `
select cs.card_id, cs.session_id
from card_sessions cs join cards c on c.id = cs.card_id
where c.board_id = ? and c.deleted_at is null and c.rev > ?`, bid, since)
	if handleErr(w, err) {
		return
	}
	defer csRows.Close()
	for csRows.Next() {
		var p cardSessionDTO
		if err := csRows.Scan(&p.CardID, &p.SessionID); handleErr(w, err) {
			return
		}
		snap.CardSessions = append(snap.CardSessions, p)
	}

	// Unread map: one row per card that has at least one event, authored by
	// someone else, past the caller's read watermark for that bucket. All-false
	// cards are omitted entirely to keep the payload small.
	unreadRows, err := q.QueryContext(ctx, `
select e.card_id,
  max(case when `+sqlUnreadComment+` then 1 else 0 end),
  max(case when `+sqlUnreadContent+` then 1 else 0 end),
  max(case when `+sqlUnreadComment+` and `+sqlMention("?")+` then 1 else 0 end)
`+sqlEventsOfOthers+` and e.board_id = ?
group by e.card_id`, uid, uid, uid, uid, bid)
	if handleErr(w, err) {
		return
	}
	defer unreadRows.Close()
	for unreadRows.Next() {
		var cardID int64
		var commentsUnread, contentUnread, mentionsUnread int
		if err := unreadRows.Scan(&cardID, &commentsUnread, &contentUnread, &mentionsUnread); handleErr(w, err) {
			return
		}
		if commentsUnread == 1 || contentUnread == 1 {
			snap.Unread[idstr.Format(cardID)] = unreadDTO{
				Content:  contentUnread == 1,
				Comments: commentsUnread == 1,
				Mentions: mentionsUnread == 1,
			}
		}
	}
	if err := unreadRows.Err(); handleErr(w, err) {
		return
	}
	countRows, err := q.QueryContext(ctx, `
select e.card_id, count(*) from timeline_events e
join cards c on c.id = e.card_id and c.deleted_at is null
where e.board_id = ? and e.type = 'comment' and e.deleted_at is null
group by e.card_id`, bid)
	if handleErr(w, err) {
		return
	}
	defer countRows.Close()
	for countRows.Next() {
		var cardID int64
		var n int
		if err := countRows.Scan(&cardID, &n); handleErr(w, err) {
			return
		}
		snap.CommentCounts[idstr.Format(cardID)] = n
	}
	if err := countRows.Err(); handleErr(w, err) {
		return
	}
	// A card someone else made or moved is unread content too (unread.go).
	movedRows, err := q.QueryContext(ctx, `
select distinct ce.card_id `+sqlCardEventsOfOthers+` and ce.board_id = ? and `+sqlUnreadCardEvent, uid, uid, bid)
	if handleErr(w, err) {
		return
	}
	defer movedRows.Close()
	for movedRows.Next() {
		var cardID int64
		if err := movedRows.Scan(&cardID); handleErr(w, err) {
			return
		}
		u := snap.Unread[idstr.Format(cardID)]
		u.Content = true
		snap.Unread[idstr.Format(cardID)] = u
	}
	if err := movedRows.Err(); handleErr(w, err) {
		return
	}
	writeJSONRevalidated(w, r, snap)
}

type patchBoardRequest struct {
	Name        *string `json:"name"`         // plaintext new name
	RatingToken *string `json:"rating_token"` // an Envelope; "" clears
	Settings    *string `json:"settings"`     // an Envelope; "" clears
}

func (s *server) handlePatchBoard(w http.ResponseWriter, r *http.Request) {
	_, bid, _, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	var req patchBoardRequest
	if !readJSON(w, r, &req) {
		return
	}
	var p patch
	if req.Name != nil {
		name := strings.TrimSpace(*req.Name)
		if name == "" {
			httpError(w, http.StatusBadRequest, "empty name")
			return
		}
		p.set("name", name)
	}
	if req.RatingToken != nil {
		token, err := optBlob(req.RatingToken)
		if err != nil {
			httpError(w, http.StatusBadRequest, "invalid rating_token")
			return
		}
		p.set("rating_token", token)
	}
	if req.Settings != nil {
		settings, err := optBlob(req.Settings)
		if err != nil {
			httpError(w, http.StatusBadRequest, "invalid settings")
			return
		}
		p.set("settings", settings)
	}
	err := s.withWriteTx(r.Context(), "patch-board", func(ctx context.Context, tx *sql.Tx) error {
		return p.apply(ctx, tx, "boards", bid)
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) handleDeleteBoard(w http.ResponseWriter, r *http.Request) {
	_, bid, role, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	if role != "owner" {
		httpError(w, http.StatusForbidden, xystrings.Default.Server.Board.DeleteOwnerOnly())
		return
	}
	err := s.withWriteTx(r.Context(), "delete-board", func(ctx context.Context, tx *sql.Tx) error {
		return tombstone(ctx, tx, "boards", "id = ?", bid)
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// boardMetaResponse: what a member may know about a board before its data key
// exists. Both facts are plaintext either way; the passphrase overlay needs them
// to offer the right way out to someone who has forgotten the password.
type boardMetaResponse struct {
	Role string `json:"role"`
	Name string `json:"name"`
}

func (s *server) handleGetBoardMeta(w http.ResponseWriter, r *http.Request) {
	_, bid, role, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	var name sql.NullString
	err := s.db.QueryRowContext(r.Context(), `select name from boards where id = ?`, bid).Scan(&name)
	if handleErr(w, err) {
		return
	}
	writeJSON(w, boardMetaResponse{Role: role, Name: name.String})
}

func (s *server) handleLeaveBoard(w http.ResponseWriter, r *http.Request) {
	uid, bid, role, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	if role == "owner" {
		httpError(w, http.StatusForbidden, xystrings.Default.Server.Board.LeaveOwnerOnly())
		return
	}
	err := s.withWriteTx(r.Context(), "leave-board", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `delete from board_members where board_id = ? and user_id = ?`, bid, uid)
		return err
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- keymeta (passphrase wrapping) ----

type keymetaResponse struct {
	KDFSalt     string `json:"kdf_salt"`
	KDFParams   string `json:"kdf_params"`
	WrappedKey  string `json:"wrapped_key"`
	VerifyToken string `json:"verify_token"`
}

func (s *server) handleGetKeymeta(w http.ResponseWriter, r *http.Request) {
	_, bid, _, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	var salt, wrapped, verify []byte
	var params string
	err := s.db.QueryRowContext(r.Context(), `select kdf_salt, kdf_params, wrapped_key, verify_token from boards where id = ?`, bid).
		Scan(&salt, &params, &wrapped, &verify)
	if handleErr(w, err) {
		return
	}
	writeJSON(w, keymetaResponse{KDFSalt: b64(salt), KDFParams: params, WrappedKey: b64(wrapped), VerifyToken: b64(verify)})
}

type putKeymetaRequest struct {
	KDFSalt    string `json:"kdf_salt"`
	KDFParams  string `json:"kdf_params"`
	WrappedKey string `json:"wrapped_key"`
}

// handlePutKeymeta re-wraps the data key after a passphrase change. The same DK
// is re-wrapped under a new KEK; board data is never re-encrypted, so the verify
// token stays valid.
func (s *server) handlePutKeymeta(w http.ResponseWriter, r *http.Request) {
	_, bid, role, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	if role != "owner" {
		httpError(w, http.StatusForbidden, xystrings.Default.Server.Board.KeymetaOwnerOnly())
		return
	}
	var req putKeymetaRequest
	if !readJSON(w, r, &req) {
		return
	}
	salt, err1 := unb64(req.KDFSalt)
	wrapped, err2 := unb64(req.WrappedKey)
	if err1 != nil || err2 != nil || req.KDFParams == "" || isPlainKDF(req.KDFParams) || len(salt) == 0 || len(wrapped) == 0 {
		httpError(w, http.StatusBadRequest, "invalid keymeta")
		return
	}
	err := s.withWriteTx(r.Context(), "put-keymeta", func(ctx context.Context, tx *sql.Tx) error {
		// The copy in the owner's Telegram is of the old words now; until the new
		// ones are sent, the board counts as never sent (passphrasetg.go).
		_, err := tx.ExecContext(ctx, `update boards set kdf_salt = ?, kdf_params = ?, wrapped_key = ?, passphrase_sent_at = null, updated_at = ? where id = ?`,
			salt, req.KDFParams, wrapped, rfc3339(time.Now()), bid)
		return err
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- members ----

type memberDTO struct {
	UserID   int64   `json:"user_id"`
	Role     string  `json:"role"`
	Username *string `json:"username"`
}

func (s *server) handleListMembers(w http.ResponseWriter, r *http.Request) {
	_, bid, _, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	rows, err := s.db.QueryContext(r.Context(), `
select m.user_id, m.role, coalesce(nullif(u.username, ''), u.telegram_username)
from board_members m join users u on u.id = m.user_id where m.board_id = ?
order by case m.role when 'owner' then 0 else 1 end, u.username`, bid)
	if handleErr(w, err) {
		return
	}
	defer rows.Close()
	out := []memberDTO{}
	for rows.Next() {
		var m memberDTO
		var uname sql.NullString
		if err := rows.Scan(&m.UserID, &m.Role, &uname); handleErr(w, err) {
			return
		}
		if uname.Valid {
			m.Username = &uname.String
		}
		out = append(out, m)
	}
	writeJSON(w, out)
}

type addMemberRequest struct {
	Username string `json:"username"`
}

func (s *server) handleAddMember(w http.ResponseWriter, r *http.Request) {
	_, bid, role, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	if role != "owner" {
		httpError(w, http.StatusForbidden, xystrings.Default.Server.Member.AddOwnerOnly())
		return
	}
	var req addMemberRequest
	if !readJSON(w, r, &req) {
		return
	}
	err := s.withWriteTx(r.Context(), "add-member", func(ctx context.Context, tx *sql.Tx) error {
		var memberID int64
		if err := tx.QueryRowContext(ctx, `select id from users where username = ?`, req.Username).Scan(&memberID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return corei18n.User(xystrings.Default.Server.Member.UserNotFound())
			}
			return err
		}
		_, err := tx.ExecContext(ctx, `
insert into board_members(board_id, user_id, role) values(?, ?, 'editor')
on conflict(board_id, user_id) do nothing`, bid, memberID)
		return err
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) handleRemoveMember(w http.ResponseWriter, r *http.Request) {
	_, bid, role, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	if role != "owner" {
		httpError(w, http.StatusForbidden, xystrings.Default.Server.Member.RemoveOwnerOnly())
		return
	}
	memberID, ok := pathInt(w, r, "userId")
	if !ok {
		return
	}
	err := s.withWriteTx(r.Context(), "remove-member", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `delete from board_members where board_id = ? and user_id = ? and role <> 'owner'`, bid, memberID)
		return err
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleListCollaborators names everyone who shares a board with the caller,
// most-shared first: the "who was my co-author again?" hint on the sharing form
// (issue #64). Only users with a username — those are the ones addMember can find.
func (s *server) handleListCollaborators(w http.ResponseWriter, r *http.Request) {
	u, ok := s.requireUser(w, r)
	if !ok {
		return
	}
	rows, err := s.db.QueryContext(r.Context(), `
select u.username from board_members me
join board_members o on o.board_id = me.board_id and o.user_id <> me.user_id
join users u on u.id = o.user_id
where me.user_id = ? and coalesce(u.username, '') <> ''
group by u.id order by count(*) desc, u.username`, u.UserID)
	if handleErr(w, err) {
		return
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); handleErr(w, err) {
			return
		}
		out = append(out, name)
	}
	writeJSON(w, out)
}
