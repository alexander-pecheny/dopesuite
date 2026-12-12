package server

import (
	"code.pecheny.me/pecheny/dopesuite/dopecore/idstr"
	"context"
	"database/sql"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ---- read markers (card_reads) + activity feed ----
//
// Read-tracking is online-only best-effort (like loadMembers on the frontend):
// it never goes through the sync outbox. See schema v7 for the schema and the
// unread computation shared with the board snapshot (boards.go).

type markReadRequest struct {
	ContentReadID *int64 `json:"content_read_id"`
	CommentReadID *int64 `json:"comment_read_id"`
}

// handleMarkRead advances (never rewinds — see the max() upsert) the caller's
// read watermarks for a card. Sending 0 for a bucket leaves it untouched. The
// answer is what is still unread on the card, for the board's dot and badge.
func (s *server) handleMarkRead(w http.ResponseWriter, r *http.Request) {
	uid, cardID, _, ok := s.requireChildAccess(w, r, childCard)
	if !ok {
		return
	}
	var req markReadRequest
	if !readJSON(w, r, &req) {
		return
	}
	var contentID, commentID int64
	if req.ContentReadID != nil {
		contentID = *req.ContentReadID
	}
	if req.CommentReadID != nil {
		commentID = *req.CommentReadID
	}
	err := s.withWriteTx(r.Context(), "mark-read", func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
insert into card_reads(user_id, card_id, content_read_id, comment_read_id, updated_at)
values(?, ?, ?, ?, ?)
on conflict(user_id, card_id) do update set
  content_read_id = max(content_read_id, excluded.content_read_id),
  comment_read_id = max(comment_read_id, excluded.comment_read_id),
  updated_at = excluded.updated_at`, uid, cardID, contentID, commentID, rfc3339(time.Now()))
		if err != nil || req.ContentReadID == nil {
			return err
		}
		// Reading a card's content reads what happened to the card itself, too:
		// that it was created or moved is seen by opening it.
		_, err = tx.ExecContext(ctx, `
update card_reads set activity_read_id = max(activity_read_id,
  (select coalesce(max(id), 0) from card_events where card_id = ?))
where user_id = ? and card_id = ?`, cardID, uid, cardID)
		return err
	})
	if handleErr(w, err) {
		return
	}
	u, err := s.cardUnread(r.Context(), uid, cardID)
	if handleErr(w, err) {
		return
	}
	writeJSON(w, u)
}

// cardUnread is one card's entry of the snapshot's unread map.
func (s *server) cardUnread(ctx context.Context, uid, cardID int64) (unreadDTO, error) {
	var comments, content, mentions, moved int
	err := s.db.QueryRowContext(ctx, `
select
  coalesce(max(case when `+sqlUnreadComment+` then 1 else 0 end), 0),
  coalesce(max(case when `+sqlUnreadContent+` then 1 else 0 end), 0),
  coalesce(max(case when `+sqlUnreadComment+` and `+sqlMention("?")+` then 1 else 0 end), 0),
  exists(select 1 `+sqlCardEventsOfOthers+` and ce.card_id = ? and `+sqlUnreadCardEvent+`)
`+sqlEventsOfOthers+` and e.card_id = ?`, uid, uid, uid, uid, cardID, uid, uid, cardID).Scan(&comments, &content, &mentions, &moved)
	return unreadDTO{Content: content == 1 || moved == 1, Comments: comments == 1, Mentions: mentions == 1}, err
}

// activityEventDTO is one row of the bell feed: another member's event, flagged
// unread/read against the caller's watermarks. It is a Timeline event (a
// comment, a reaction, a description edit, a label, an attachment), with its
// sealed payload, or a Card Event — card_create, card_move, card_delete —
// which has no payload and names Lists instead.
type activityEventDTO struct {
	ID       int64  `json:"id"`
	BoardID  int64  `json:"board_id"`
	CardID   int64  `json:"card_id"`
	Type     string `json:"type"`
	AuthorID int64  `json:"author_user_id"`
	// AuthorUsername names the author without the member roster — see
	// timelineEventDTO. The bell words its rows the way the timeline does, so it
	// has to be able to name the same people.
	AuthorUsername *string `json:"author_username,omitempty"`
	CreatedAt      string  `json:"created_at"`
	Payload        string  `json:"payload,omitempty"`
	Unread         bool    `json:"unread"`
	// Mention: this row names the caller — the bell panel paints it red while
	// Unread holds. MentionReply: it does so by replying to their comment
	// (the two are told apart so the row's wording can be honest: a reply to
	// a THIRD person that @-mentions you is not a reply to you).
	Mention      bool   `json:"mention"`
	MentionReply bool   `json:"mention_reply"`
	ReplyToID    *int64 `json:"reply_to_id,omitempty"`
	// FromListID and ToListID are a Card Event's Lists: a move has both, a
	// create the List it was made in, a delete the List it was in.
	FromListID *int64 `json:"from_list_id,omitempty"`
	ToListID   *int64 `json:"to_list_id,omitempty"`
}

// activityCardDTO is a Card the feed names, as ciphertext: the bell words the
// row with the Card's title, and a deleted Card, or one on a board that is
// not open, is not in the client's state to take it from.
type activityCardDTO struct {
	BoardID     int64  `json:"board_id"`
	ListID      int64  `json:"list_id"`
	Kind        string `json:"kind"`
	Description string `json:"description"`
	Alias       string `json:"alias,omitempty"`
	Deleted     bool   `json:"deleted,omitempty"`
}

// activityListDTO is a List the feed names: its board says which key opens
// the title.
type activityListDTO struct {
	BoardID int64  `json:"board_id"`
	Title   string `json:"title"`
}

// activityResponse is the feed with what its rows name: the cards, the
// lists and the boards (plaintext names).
type activityResponse struct {
	Events []activityEventDTO         `json:"events"`
	Cards  map[string]activityCardDTO `json:"cards"`
	Lists  map[string]activityListDTO `json:"lists"`
	Boards map[string]string          `json:"boards"`
}

// How many events the bell panel gets when it does not ask, and at most.
const (
	defaultActivityLimit = 50
	maxActivityLimit     = 200
)

// activityLimit reads ?limit=: the default when absent or bad, capped.
func activityLimit(v string) int {
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return defaultActivityLimit
	}
	return min(n, maxActivityLimit)
}

// boardIDsParam reads ?boards=1,2,3. A malformed id is a 400: the client
// builds this list itself.
func boardIDsParam(v string) ([]int64, bool) {
	var out []int64
	for _, f := range strings.Split(v, ",") {
		if f = strings.TrimSpace(f); f == "" {
			continue
		}
		n, err := idstr.Parse(f)
		if err != nil || n <= 0 {
			return nil, false
		}
		out = append(out, n)
	}
	return out, true
}

// inList is "(?,?,?)" for n values, and the values as args.
func inList(ids []int64) (string, []any) {
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	return "(" + strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",") + ")", args
}

// memberBoards keeps the boards of ids the user is a member of and that are
// live, with their names. A board the caller cannot see is dropped, not an
// error: the client sends the boards it holds keys for, and one of them may
// have been left or deleted since.
func (s *server) memberBoards(ctx context.Context, uid int64, ids []int64) (map[int64]string, error) {
	out := map[int64]string{}
	if len(ids) == 0 {
		return out, nil
	}
	in, args := inList(ids)
	rows, err := s.db.QueryContext(ctx, `
select b.id, coalesce(b.name, '') from boards b join board_members m on m.board_id = b.id
where m.user_id = ? and b.deleted_at is null and b.id in `+in, append([]any{uid}, args...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, err
		}
		out[id] = name
	}
	return out, rows.Err()
}

// handleActivity is the bell feed: other members' events on the given boards
// (?boards=1,2,3 — the client sends the boards it can read), newest first.
// ?unread=1 keeps the unread ones. `?limit=` defaults to 50, capped at 200.
func (s *server) handleActivity(w http.ResponseWriter, r *http.Request) {
	u, ok := s.requireUser(w, r)
	if !ok {
		return
	}
	uid := u.UserID
	q := r.URL.Query()
	ids, ok := boardIDsParam(q.Get("boards"))
	if !ok {
		httpError(w, http.StatusBadRequest, "bad boards")
		return
	}
	limit := activityLimit(q.Get("limit"))
	unreadOnly := q.Get("unread") == "1"
	ctx := r.Context()
	boards, err := s.memberBoards(ctx, uid, ids)
	if handleErr(w, err) {
		return
	}
	resp := activityResponse{Events: []activityEventDTO{}, Cards: map[string]activityCardDTO{}, Lists: map[string]activityListDTO{}, Boards: map[string]string{}}
	if len(boards) == 0 {
		writeJSON(w, resp)
		return
	}
	live := make([]int64, 0, len(boards))
	for id, name := range boards {
		live = append(live, id)
		resp.Boards[idstr.Format(id)] = name
	}
	timeline, err := s.timelineActivity(ctx, uid, live, unreadOnly, limit)
	if handleErr(w, err) {
		return
	}
	structural, err := s.cardActivity(ctx, uid, live, unreadOnly, limit)
	if handleErr(w, err) {
		return
	}
	// One stream, newest first. The two tables number their rows apart, so
	// time orders them; within a second a Card Event (a card made, then
	// commented on) goes below what followed it.
	events := append(timeline, structural...)
	sort.SliceStable(events, func(i, j int) bool {
		if events[i].CreatedAt != events[j].CreatedAt {
			return events[i].CreatedAt > events[j].CreatedAt
		}
		return !isCardEvent(events[i].Type) && isCardEvent(events[j].Type)
	})
	if len(events) > limit {
		events = events[:limit]
	}
	resp.Events = events
	if err := s.activityNames(ctx, &resp); handleErr(w, err) {
		return
	}
	writeJSON(w, resp)
}

func (s *server) timelineActivity(ctx context.Context, uid int64, boards []int64, unreadOnly bool, limit int) ([]activityEventDTO, error) {
	in, bargs := inList(boards)
	filter := ""
	if unreadOnly {
		filter = " and " + sqlUnread
	}
	args := append([]any{uid, uid, uid, uid}, bargs...)
	rows, err := s.db.QueryContext(ctx, `
select e.id, e.board_id, e.card_id, e.type, e.author_user_id,
  (select coalesce(nullif(u.username, ''), u.telegram_username)
     from users u where u.id = e.author_user_id),
  e.created_at, e.payload, e.reply_to_id,
  case when `+sqlUnread+` then 1 else 0 end as unread,
  case when `+sqlMentionExplicit("?")+` then 1 else 0 end as mention_explicit,
  case when `+sqlMentionReply("?")+` then 1 else 0 end as mention_reply
`+sqlEventsOfOthers+` and e.board_id in `+in+filter+`
order by e.id desc
limit ?`, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []activityEventDTO{}
	for rows.Next() {
		var e activityEventDTO
		var payload []byte
		var replyTo sql.NullInt64
		var authorName sql.NullString
		var unread, explicit, reply int
		if err := rows.Scan(&e.ID, &e.BoardID, &e.CardID, &e.Type, &e.AuthorID, &authorName, &e.CreatedAt, &payload, &replyTo, &unread, &explicit, &reply); err != nil {
			return nil, err
		}
		if authorName.Valid {
			e.AuthorUsername = &authorName.String
		}
		e.Payload = b64(payload)
		e.Unread = unread == 1
		e.Mention = explicit == 1 || reply == 1
		e.MentionReply = reply == 1 && explicit == 0
		if replyTo.Valid {
			e.ReplyToID = &replyTo.Int64
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// cardActivity reads the Card Events of others. A delete is never unread: its
// card is gone, so there is nothing to open that would read it.
func (s *server) cardActivity(ctx context.Context, uid int64, boards []int64, unreadOnly bool, limit int) ([]activityEventDTO, error) {
	in, bargs := inList(boards)
	filter := ""
	if unreadOnly {
		filter = " and " + sqlUnreadCardEvent
	}
	args := append([]any{uid, uid}, bargs...)
	rows, err := s.db.QueryContext(ctx, `
select ce.id, ce.board_id, ce.card_id, ce.type, ce.author_user_id,
  (select coalesce(nullif(u.username, ''), u.telegram_username)
     from users u where u.id = ce.author_user_id),
  ce.created_at, ce.from_list_id, ce.to_list_id,
  case when `+sqlUnreadCardEvent+` then 1 else 0 end as unread
`+sqlCardEventsOfOthers+` and ce.board_id in `+in+filter+`
order by ce.id desc
limit ?`, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []activityEventDTO{}
	for rows.Next() {
		var e activityEventDTO
		var typ string
		var authorName sql.NullString
		var from, to sql.NullInt64
		var unread int
		if err := rows.Scan(&e.ID, &e.BoardID, &e.CardID, &typ, &e.AuthorID, &authorName, &e.CreatedAt, &from, &to, &unread); err != nil {
			return nil, err
		}
		e.Type = "card_" + typ
		if authorName.Valid {
			e.AuthorUsername = &authorName.String
		}
		if from.Valid {
			e.FromListID = &from.Int64
		}
		if to.Valid {
			e.ToListID = &to.Int64
		}
		e.Unread = unread == 1
		out = append(out, e)
	}
	return out, rows.Err()
}

func isCardEvent(typ string) bool { return strings.HasPrefix(typ, "card_") }

// activityNames fills the cards and lists the feed's rows name.
func (s *server) activityNames(ctx context.Context, resp *activityResponse) error {
	cardSet, listSet := map[int64]bool{}, map[int64]bool{}
	for _, e := range resp.Events {
		cardSet[e.CardID] = true
		for _, l := range []*int64{e.FromListID, e.ToListID} {
			if l != nil {
				listSet[*l] = true
			}
		}
	}
	if len(cardSet) == 0 {
		return nil
	}
	if err := s.activityCards(ctx, resp, keys(cardSet)); err != nil {
		return err
	}
	for _, c := range resp.Cards {
		listSet[c.ListID] = true
	}
	return s.activityLists(ctx, resp, keys(listSet))
}

func keys(set map[int64]bool) []int64 {
	out := make([]int64, 0, len(set))
	for id := range set {
		out = append(out, id)
	}
	return out
}

func (s *server) activityCards(ctx context.Context, resp *activityResponse, ids []int64) error {
	in, args := inList(ids)
	rows, err := s.db.QueryContext(ctx, `
select id, board_id, list_id, kind, description, alias, deleted_at is not null from cards where id in `+in, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var c activityCardDTO
		var desc, alias []byte
		if err := rows.Scan(&id, &c.BoardID, &c.ListID, &c.Kind, &desc, &alias, &c.Deleted); err != nil {
			return err
		}
		c.Description = b64(desc)
		if len(alias) > 0 {
			c.Alias = b64(alias)
		}
		resp.Cards[idstr.Format(id)] = c
	}
	return rows.Err()
}

func (s *server) activityLists(ctx context.Context, resp *activityResponse, ids []int64) error {
	in, args := inList(ids)
	rows, err := s.db.QueryContext(ctx, `select id, board_id, title from lists where id in `+in, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var l activityListDTO
		var title []byte
		if err := rows.Scan(&id, &l.BoardID, &title); err != nil {
			return err
		}
		l.Title = b64(title)
		resp.Lists[idstr.Format(id)] = l
	}
	return rows.Err()
}

type readAllRequest struct {
	BoardIDs []int64 `json:"board_ids"`
}

// handleReadAll marks every card of the given boards read — the bell's
// mark-all-read, over whichever boards the panel shows. Boards the caller
// is not a member of are skipped, as in the feed.
func (s *server) handleReadAll(w http.ResponseWriter, r *http.Request) {
	u, ok := s.requireUser(w, r)
	if !ok {
		return
	}
	var req readAllRequest
	if !readJSON(w, r, &req) {
		return
	}
	boards, err := s.memberBoards(r.Context(), u.UserID, req.BoardIDs)
	if handleErr(w, err) {
		return
	}
	err = s.withWriteTx(r.Context(), "read-all", func(ctx context.Context, tx *sql.Tx) error {
		for bid := range boards {
			if err := readAllBoard(ctx, tx, u.UserID, bid); err != nil {
				return err
			}
		}
		return nil
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// readAllBoard upserts every board card's watermarks to their current
// per-bucket max, i.e. marks the whole board read.
func readAllBoard(ctx context.Context, tx *sql.Tx, uid, bid int64) error {
	now := rfc3339(time.Now())
	if _, err := tx.ExecContext(ctx, `
insert into card_reads(user_id, card_id, content_read_id, comment_read_id, updated_at)
select ?, c.id,
  coalesce(max(case when not `+sqlCommentBucket+` then e.id end), 0),
  coalesce(max(case when `+sqlCommentBucket+` then e.id end), 0),
  ?
from cards c left join timeline_events e on e.card_id = c.id
where c.board_id = ? and c.deleted_at is null
group by c.id
on conflict(user_id, card_id) do update set
  content_read_id = max(content_read_id, excluded.content_read_id),
  comment_read_id = max(comment_read_id, excluded.comment_read_id),
  updated_at = excluded.updated_at`, uid, now, bid); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `
insert into card_reads(user_id, card_id, activity_read_id, updated_at)
select ?, ce.card_id, max(ce.id), ?
from card_events ce join cards c on c.id = ce.card_id and c.deleted_at is null
where ce.board_id = ?
group by ce.card_id
on conflict(user_id, card_id) do update set
  activity_read_id = max(activity_read_id, excluded.activity_read_id),
  updated_at = excluded.updated_at`, uid, now, bid)
	return err
}

// markCopiedRead marks the history just imported onto the cards read for every
// member of the board. It is a copy of history someone already had in front of
// them (a cloned list, a card copied across boards, an archive), not news: a
// copy used to light every comment in it up as unread for everyone but its
// author. The cards are fresh copies, so every event on them is imported.
func markCopiedRead(ctx context.Context, tx *sql.Tx, bid int64, cards map[int64]bool) error {
	now := rfc3339(time.Now())
	for cardID := range cards {
		if _, err := tx.ExecContext(ctx, `
insert into card_reads(user_id, card_id, content_read_id, comment_read_id, updated_at)
select m.user_id, e.card_id,
  coalesce(max(case when not `+sqlCommentBucket+` then e.id end), 0),
  coalesce(max(case when `+sqlCommentBucket+` then e.id end), 0),
  ?
from timeline_events e join board_members m on m.board_id = ?
where e.card_id = ?
group by m.user_id, e.card_id
on conflict(user_id, card_id) do update set
  content_read_id = max(content_read_id, excluded.content_read_id),
  comment_read_id = max(comment_read_id, excluded.comment_read_id),
  updated_at = excluded.updated_at`, now, bid, cardID); err != nil {
			return err
		}
	}
	return nil
}
