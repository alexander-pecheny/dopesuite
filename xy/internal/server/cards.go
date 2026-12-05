package server

import (
	"context"
	"database/sql"
	"net/http"
	"time"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
	xystrings "xy/i18nstrings"

	"code.pecheny.me/pecheny/dopesuite/chgksuite/cardkind"
)

type cardDTO struct {
	ID          int64   `json:"id"`
	ListID      int64   `json:"list_id"`
	Kind        string  `json:"kind"`
	Desc        string  `json:"description"`
	Rank        string  `json:"rank"`
	HandoutMeta *string `json:"handout_meta,omitempty"` // nil = no saved handout settings
	Alias       *string `json:"alias,omitempty"`        // nil = no alias
	Seen        *string `json:"seen,omitempty"`         // nil = Seen is exactly the Playings
	// CreatedAt anchors the timeline: the client shows it as a "card created"
	// line under the oldest event, so every later timestamp has something to be
	// read against. Deliberately NOT a timeline event — the column already
	// exists on every card ever made, where an event would only cover new ones.
	CreatedAt string `json:"created_at"`
	// Same marks a card in a delta whose content has not changed since the
	// delta's base: only ListID and Rank are filled, and the client keeps the
	// rest of what it has.
	Same bool `json:"same,omitempty"`
}

// cardLabelDTO is one label ASSIGNMENT. SessionID nil = the author's own view of
// the question; set = what the testers thought at that sitting. The same label
// may appear twice on one card, once each way.
type cardLabelDTO struct {
	CardID    int64  `json:"card_id"`
	LabelID   int64  `json:"label_id"`
	SessionID *int64 `json:"session_id,omitempty"`
}

// tourTesterDTO is one session named by one tour's Declaration.
// tourTesterDTO is one session a tour's Declaration names — or, with a null
// SessionID, the marker that the tour declared and names nobody.
type tourTesterDTO struct {
	ListID    *int64 `json:"list_id,omitempty"`
	GroupID   *int64 `json:"group_id,omitempty"`
	SessionID *int64 `json:"session_id"`
}

// tourDeclarationDTO is one tour's Declaration: the people its Tester List
// names, as an encrypted JSON list. An empty list still declares.
type tourDeclarationDTO struct {
	ListID  *int64 `json:"list_id,omitempty"`
	GroupID *int64 `json:"group_id,omitempty"`
	Names   string `json:"names"`
}

// cardSessionDTO is one Playing: this question was played at that test.
type cardSessionDTO struct {
	CardID    int64 `json:"card_id"`
	SessionID int64 `json:"session_id"`
}

func scanCards(ctx context.Context, q querier, boardID int64) ([]cardDTO, error) {
	rows, err := q.QueryContext(ctx, `
select id, list_id, kind, description, rank, handout_meta, alias, seen, created_at
from cards where board_id = ? and deleted_at is null order by rank`, boardID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []cardDTO{}
	for rows.Next() {
		var c cardDTO
		var desc, handoutMeta, alias, seen []byte
		if err := rows.Scan(&c.ID, &c.ListID, &c.Kind, &desc, &c.Rank, &handoutMeta, &alias, &seen, &c.CreatedAt); err != nil {
			return nil, err
		}
		fillCardContent(&c, desc, handoutMeta, alias, seen)
		out = append(out, c)
	}
	return out, rows.Err()
}

// fillCardContent sets a card's content fields from their columns.
func fillCardContent(c *cardDTO, desc, handoutMeta, alias, seen []byte) {
	c.Desc = b64(desc)
	c.HandoutMeta = optB64(handoutMeta)
	c.Alias = optB64(alias)
	c.Seen = optB64(seen)
}

type createCardRequest struct {
	Desc        string  `json:"description"`
	Rank        string  `json:"rank"`
	Kind        string  `json:"kind"`
	HandoutMeta *string `json:"handout_meta"` // optional handout-gen settings
	Alias       *string `json:"alias"`        // optional short label shown instead of the card's text
	Seen        *string `json:"seen"`         // optional hand corrections to who saw it
}

// validCardKind allowlists the card kinds the client may set: cardkind's
// table, which TestCardKindCheckMatchesTable holds the cards.kind CHECK to.
func validCardKind(kind string) bool { return cardkind.Valid(kind) }

func (s *server) handleCreateCard(w http.ResponseWriter, r *http.Request) {
	uid, listID, bid, ok := s.requireChildAccess(w, r, childList)
	if !ok {
		return
	}
	var req createCardRequest
	if !readJSON(w, r, &req) {
		return
	}
	desc, err := unb64(req.Desc)
	if err != nil || req.Rank == "" {
		httpError(w, http.StatusBadRequest, "invalid card fields")
		return
	}
	kind := req.Kind
	if kind == "" {
		kind = cardkind.Normal
	}
	if !validCardKind(kind) {
		httpError(w, http.StatusBadRequest, "bad card kind")
		return
	}
	handoutMeta, err := optBlob(req.HandoutMeta)
	if err != nil {
		httpError(w, http.StatusBadRequest, "invalid handout_meta")
		return
	}
	alias, err := optBlob(req.Alias)
	if err != nil {
		httpError(w, http.StatusBadRequest, "invalid alias")
		return
	}
	seen, err := optBlob(req.Seen)
	if err != nil {
		httpError(w, http.StatusBadRequest, "invalid seen")
		return
	}
	now := time.Now()
	var id int64
	err = s.withWriteTx(r.Context(), "create-card", func(ctx context.Context, tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `
insert into cards(board_id, list_id, kind, description, rank, handout_meta, alias, seen, created_at, updated_at) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			bid, listID, kind, desc, req.Rank, handoutMeta, alias, seen, rfc3339(now), rfc3339(now))
		if err != nil {
			return err
		}
		if id, err = res.LastInsertId(); err != nil {
			return err
		}
		return recordCardEvent(ctx, tx, cardEvent{BoardID: bid, CardID: id, Type: "create", AuthorID: uid, ToList: listID})
	})
	if handleErr(w, err) {
		return
	}
	writeJSON(w, map[string]any{"id": id})
}

type patchCardRequest struct {
	Desc        *string `json:"description"`
	Rank        *string `json:"rank"`
	ListID      *int64  `json:"list_id"`
	Kind        *string `json:"kind"`         // optional kind change (feature: change card type after creation)
	DescEvent   *string `json:"desc_event"`   // optional desc_edit timeline payload
	HandoutMeta *string `json:"handout_meta"` // optional handout-gen settings; "" clears (sets NULL)
	Alias       *string `json:"alias"`        // optional short card label; "" clears (sets NULL)
	Seen        *string `json:"seen"`         // optional hand corrections to Seen; "" clears (sets NULL)
}

// optBlob maps an optional base64 field to nullable blob bytes: nil pointer or
// empty string → NULL; otherwise the decoded envelope.
func optBlob(b64v *string) ([]byte, error) {
	if b64v == nil || *b64v == "" {
		return nil, nil
	}
	return unb64(*b64v)
}

func (s *server) handlePatchCard(w http.ResponseWriter, r *http.Request) {
	uid, cardID, bid, ok := s.requireChildAccess(w, r, childCard)
	if !ok {
		return
	}
	var req patchCardRequest
	if !readJSON(w, r, &req) {
		return
	}
	err := s.withWriteTx(r.Context(), "patch-card", func(ctx context.Context, tx *sql.Tx) error {
		var p patch
		if req.Desc != nil {
			desc, err := unb64(*req.Desc)
			if err != nil {
				return corei18n.User("invalid description")
			}
			p.set("description", desc)
			if req.DescEvent != nil {
				if err := appendEvent(ctx, tx, bid, cardID, "desc_edit", uid, *req.DescEvent); err != nil {
					return err
				}
			}
		}
		if req.HandoutMeta != nil {
			handoutMeta, err := optBlob(req.HandoutMeta)
			if err != nil {
				return corei18n.User("invalid handout_meta")
			}
			p.set("handout_meta", handoutMeta)
		}
		if req.Alias != nil {
			alias, err := optBlob(req.Alias)
			if err != nil {
				return corei18n.User("invalid alias")
			}
			p.set("alias", alias)
		}
		if req.Seen != nil {
			seen, err := optBlob(req.Seen)
			if err != nil {
				return corei18n.User("invalid seen")
			}
			p.set("seen", seen)
		}
		if req.Rank != nil {
			p.set("rank", *req.Rank)
		}
		if req.Kind != nil {
			if !validCardKind(*req.Kind) {
				return corei18n.User("bad card kind")
			}
			p.set("kind", *req.Kind)
		}
		if req.ListID != nil {
			if err := onBoard(ctx, tx, childList, *req.ListID, bid); err != nil {
				return err
			}
			var from int64
			if err := tx.QueryRowContext(ctx, `select list_id from cards where id = ?`, cardID).Scan(&from); err != nil {
				return err
			}
			if from != *req.ListID {
				if err := recordCardEvent(ctx, tx, cardEvent{BoardID: bid, CardID: cardID, Type: "move", AuthorID: uid, FromList: from, ToList: *req.ListID}); err != nil {
					return err
				}
			}
			p.set("list_id", *req.ListID)
		}
		return p.apply(ctx, tx, "cards", cardID)
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) handleDeleteCard(w http.ResponseWriter, r *http.Request) {
	uid, cardID, _, ok := s.requireChildAccess(w, r, childCard)
	if !ok {
		return
	}
	err := s.withWriteTx(r.Context(), "delete-card", func(ctx context.Context, tx *sql.Tx) error {
		if err := recordCardDeletes(ctx, tx, uid, "id = ?", cardID); err != nil {
			return err
		}
		return tombstone(ctx, tx, "cards", "id = ?", cardID)
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// labelAssignment is one (label, optional playing) pair — see cardLabelDTO.
type labelAssignment struct {
	LabelID   int64  `json:"label_id"`
	SessionID *int64 `json:"session_id"`
}

type setCardLabelsRequest struct {
	Labels []labelAssignment `json:"labels"`
	Events []eventInput      `json:"events"` // optional label_add/label_remove timeline events
}

type eventInput struct {
	Type    string `json:"type"`
	Payload string `json:"payload"`
}

func (s *server) handleSetCardLabels(w http.ResponseWriter, r *http.Request) {
	uid, cardID, bid, ok := s.requireChildAccess(w, r, childCard)
	if !ok {
		return
	}
	var req setCardLabelsRequest
	if !readJSON(w, r, &req) {
		return
	}
	err := s.withWriteTx(r.Context(), "set-card-labels", func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `delete from card_labels where card_id = ?`, cardID); err != nil {
			return err
		}
		for _, a := range req.Labels {
			if err := onBoard(ctx, tx, childLabel, a.LabelID, bid); err != nil {
				return err
			}
			// A scoped assignment must name a Playing that exists — a "taken"
			// whose "at what" is not a state the model has.
			if a.SessionID != nil {
				var played int
				if err := tx.QueryRowContext(ctx,
					`select count(*) from card_sessions where card_id = ? and session_id = ?`, cardID, *a.SessionID).Scan(&played); err != nil {
					return err
				}
				if played == 0 {
					return corei18n.User(xystrings.Default.Server.Card.QuestionNotMarked())
				}
			}
			if _, err := tx.ExecContext(ctx,
				`insert or ignore into card_labels(card_id, label_id, session_id) values(?, ?, ?)`,
				cardID, a.LabelID, a.SessionID); err != nil {
				return err
			}
		}
		for _, ev := range req.Events {
			if ev.Type != "label_add" && ev.Type != "label_remove" {
				return corei18n.User("bad label event type")
			}
			if err := appendEvent(ctx, tx, bid, cardID, ev.Type, uid, ev.Payload); err != nil {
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

// requireTestable refuses a new Playing on a card no test plays (a meta, a
// heading, an appeal…). Playings it already has can still be taken off, so a
// card whose kind changed after it was marked is not stuck with them.
func requireTestable(ctx context.Context, tx *sql.Tx, cardID int64, keep map[int64]bool, have []int64) error {
	had := map[int64]bool{}
	for _, sid := range have {
		had[sid] = true
	}
	adds := false
	for sid := range keep {
		if !had[sid] {
			adds = true
		}
	}
	if !adds {
		return nil
	}
	var kind string
	if err := tx.QueryRowContext(ctx, `select kind from cards where id = ?`, cardID).Scan(&kind); err != nil {
		return err
	}
	if !cardkind.Testable(kind) {
		return corei18n.User(xystrings.Default.Server.Card.NotTestable())
	}
	return nil
}

// handleSetCardSessions replaces a card's Playings: which tests this question was
// played at. Dropping one takes the labels scoped to it — a label scoped to a
// playing that no longer exists cannot be read (ADR-0004) — which the FK does,
// so the client confirms the count first.
func (s *server) handleSetCardSessions(w http.ResponseWriter, r *http.Request) {
	_, cardID, bid, ok := s.requireChildAccess(w, r, childCard)
	if !ok {
		return
	}
	var req struct {
		SessionIDs []int64 `json:"session_ids"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	err := s.withWriteTx(r.Context(), "set-card-sessions", func(ctx context.Context, tx *sql.Tx) error {
		keep := map[int64]bool{}
		for _, sid := range req.SessionIDs {
			if err := onBoard(ctx, tx, childSession, sid, bid); err != nil {
				return err
			}
			keep[sid] = true
		}
		rows, err := tx.QueryContext(ctx, `select session_id from card_sessions where card_id = ?`, cardID)
		if err != nil {
			return err
		}
		var have []int64
		for rows.Next() {
			var sid int64
			if err := rows.Scan(&sid); err != nil {
				rows.Close()
				return err
			}
			have = append(have, sid)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if err := requireTestable(ctx, tx, cardID, keep, have); err != nil {
			return err
		}
		for _, sid := range have {
			if keep[sid] {
				continue
			}
			// Explicit, not by FK: the cascade fires when the SESSION dies, and this
			// is the card walking away from a session that still exists.
			if _, err := tx.ExecContext(ctx,
				`delete from card_labels where card_id = ? and session_id = ?`, cardID, sid); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`delete from card_sessions where card_id = ? and session_id = ?`, cardID, sid); err != nil {
				return err
			}
		}
		for sid := range keep {
			if _, err := tx.ExecContext(ctx,
				`insert or ignore into card_sessions(card_id, session_id) values(?, ?)`, cardID, sid); err != nil {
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

// handleSetTourTesters replaces one tour's Declaration. The tour is a list or a
// whole group (exportScope), so exactly one of the two ids is given.
func (s *server) handleSetTourTesters(w http.ResponseWriter, r *http.Request) {
	_, bid, _, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	var req struct {
		ListID     *int64  `json:"list_id"`
		GroupID    *int64  `json:"group_id"`
		SessionIDs []int64 `json:"session_ids"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if (req.ListID == nil) == (req.GroupID == nil) {
		httpError(w, http.StatusBadRequest, xystrings.Default.Server.Card.ScopeExactlyOne())
		return
	}
	err := s.withWriteTx(r.Context(), "set-tour-testers", func(ctx context.Context, tx *sql.Tx) error {
		scope, tour, id := "list_id", childList, req.ListID
		if req.GroupID != nil {
			scope, tour, id = "group_id", childGroup, req.GroupID
		}
		if err := onBoard(ctx, tx, tour, *id, bid); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `delete from tour_testers where `+scope+` = ?`, *id); err != nil {
			return err
		}
		// A client from before v26 declaring by session wins over the names a
		// newer one wrote, the same way the newer one's write clears these rows.
		if _, err := tx.ExecContext(ctx, `delete from tour_declarations where `+scope+` = ?`, *id); err != nil {
			return err
		}
		// A tour that names nobody still declares: one marker row, so the custom
		// does not re-tick what the editor just cleared.
		if len(req.SessionIDs) == 0 {
			_, err := tx.ExecContext(ctx,
				`insert into tour_testers(board_id, list_id, group_id, session_id) values(?, ?, ?, null)`,
				bid, req.ListID, req.GroupID)
			return err
		}
		for _, sid := range req.SessionIDs {
			if err := onBoard(ctx, tx, childSession, sid, bid); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`insert or ignore into tour_testers(board_id, list_id, group_id, session_id) values(?, ?, ?, ?)`,
				bid, req.ListID, req.GroupID, sid); err != nil {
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

// handleSetTourDeclaration replaces one tour's Declaration with a list of
// people (schema v26). It also drops the tour's rows in tour_testers, which
// named sessions: the client read them as names before it wrote this.
func (s *server) handleSetTourDeclaration(w http.ResponseWriter, r *http.Request) {
	_, bid, _, ok := s.requireBoard(w, r, "id")
	if !ok {
		return
	}
	var req struct {
		ListID  *int64 `json:"list_id"`
		GroupID *int64 `json:"group_id"`
		Names   string `json:"names"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	if (req.ListID == nil) == (req.GroupID == nil) {
		httpError(w, http.StatusBadRequest, xystrings.Default.Server.Card.ScopeExactlyOne())
		return
	}
	names, err := unb64(req.Names)
	if err != nil || len(names) == 0 {
		httpError(w, http.StatusBadRequest, "invalid names")
		return
	}
	err = s.withWriteTx(r.Context(), "set-tour-declaration", func(ctx context.Context, tx *sql.Tx) error {
		scope, tour, id := "list_id", childList, req.ListID
		if req.GroupID != nil {
			scope, tour, id = "group_id", childGroup, req.GroupID
		}
		if err := onBoard(ctx, tx, tour, *id, bid); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `delete from tour_testers where `+scope+` = ?`, *id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `delete from tour_declarations where `+scope+` = ?`, *id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx,
			`insert into tour_declarations(board_id, list_id, group_id, names) values(?, ?, ?, ?)`,
			bid, req.ListID, req.GroupID, names)
		return err
	})
	if handleErr(w, err) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
