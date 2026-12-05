package server

import (
	"strconv"
	"testing"
)

// TestCardEvents: a card made, moved and deleted by B reaches A's bell feed as
// card_create, card_move and card_delete; the first two make the card unread
// until A opens it, a delete never is; a move within a List is no event; the
// feed covers exactly the boards asked for that A is a member of, and
// ?unread=1 keeps the unread rows.
func TestCardEvents(t *testing.T) {
	ts, srv := newTestServer(t)
	a := registerUser(t, srv, ts, 990101, "ce-a")
	b := registerUser(t, srv, ts, 990102, "ce-b")
	var meB meResponse
	b.decode(b.do("GET", "/api/auth/me", nil), &meB)

	newBoard := func(c *apiClient, name string) int64 {
		resp := c.do("POST", "/api/boards", map[string]string{
			"name": name, "kdf_salt": enc("salt"), "kdf_params": `{"kdf":"scrypt","N":32768,"r":8,"p":1}`,
			"wrapped_key": enc("wrapped"), "verify_token": enc("verify"),
		})
		mustStatus(t, resp, 200)
		var out struct{ ID int64 }
		c.decode(resp, &out)
		return out.ID
	}
	newList := func(c *apiClient, board int64) string {
		resp := c.do("POST", "/api/boards/"+itoa(board)+"/lists", map[string]string{"title": enc("l"), "rank": "m"})
		mustStatus(t, resp, 200)
		var out struct{ ID int64 }
		c.decode(resp, &out)
		return itoa(out.ID)
	}
	newCard := func(c *apiClient, list, rank string) string {
		resp := c.do("POST", "/api/lists/"+list+"/cards", map[string]string{"description": enc("q"), "rank": rank})
		mustStatus(t, resp, 200)
		var out struct{ ID int64 }
		c.decode(resp, &out)
		return itoa(out.ID)
	}
	feed := func(query string) activityResponse {
		var out activityResponse
		a.decode(a.do("GET", "/api/activity?"+query, nil), &out)
		return out
	}

	board := newBoard(a, "shared")
	addBoardMember(t, srv, board, meB.UserID)
	l1, l2 := newList(a, board), newList(a, board)
	newCard(a, l1, "a") // A's own: never in A's feed

	kept := newCard(b, l1, "m")
	gone := newCard(b, l1, "n")
	mustStatus(t, b.do("PATCH", "/api/cards/"+kept, map[string]any{"rank": "p"}), 204) // same List: no event
	mustStatus(t, b.do("PATCH", "/api/cards/"+kept, map[string]any{"list_id": atoi(t, l2), "rank": "m"}), 204)
	mustStatus(t, b.do("DELETE", "/api/cards/"+gone, nil), 204)

	got := feed("boards=" + itoa(board))
	var types []string
	for _, e := range got.Events {
		types = append(types, e.Type+":"+itoa(e.CardID))
		if e.AuthorID != meB.UserID {
			t.Fatalf("event %+v is not B's", e)
		}
	}
	// A deleted card keeps only its delete: what it went through before is moot.
	want := []string{"card_delete:" + gone, "card_move:" + kept, "card_create:" + kept}
	if len(types) != len(want) {
		t.Fatalf("feed = %v, want %v", types, want)
	}
	for _, w := range want {
		found := false
		for _, ty := range types {
			found = found || ty == w
		}
		if !found {
			t.Fatalf("feed = %v, missing %s", types, w)
		}
	}
	for _, e := range got.Events {
		if e.Type == "card_move" && (e.FromListID == nil || itoa(*e.FromListID) != l1 || e.ToListID == nil || itoa(*e.ToListID) != l2) {
			t.Fatalf("move %+v, want %s → %s", e, l1, l2)
		}
		if e.Type == "card_delete" && e.Unread {
			t.Fatalf("a delete is unread: %+v", e)
		}
	}
	if c, ok := got.Cards[gone]; !ok || !c.Deleted {
		t.Fatalf("deleted card in feed = %+v, ok=%v", c, ok)
	}
	if _, ok := got.Lists[l2]; !ok {
		t.Fatalf("lists %v lack %s", got.Lists, l2)
	}
	if got.Boards[itoa(board)] != "shared" {
		t.Fatalf("boards = %v", got.Boards)
	}

	// The moved card is unread for A until A opens it.
	if u := getBoardSnapshot(a, itoa(board)).Unread; !u[kept].Content || len(u) != 1 {
		t.Fatalf("unread = %v, want %s content-only", u, kept)
	}
	if n := len(feed("boards=" + itoa(board) + "&unread=1").Events); n != 2 {
		t.Fatalf("unread feed has %d rows, want kept's create and move", n)
	}
	mustStatus(t, a.do("POST", "/api/cards/"+kept+"/read", map[string]any{"content_read_id": 0}), 204)
	if u := getBoardSnapshot(a, itoa(board)).Unread; len(u) != 0 {
		t.Fatalf("unread after opening = %v", u)
	}
	if n := len(feed("boards=" + itoa(board) + "&unread=1").Events); n != 0 {
		t.Fatalf("unread feed after opening has %d rows", n)
	}

	// Several boards: A's second board is in, B's own board (A is no member) is
	// dropped without an error.
	other := newBoard(a, "other")
	addBoardMember(t, srv, other, meB.UserID)
	newCard(b, newList(a, other), "m")
	foreign := newBoard(b, "b only")
	newCard(b, newList(b, foreign), "m")
	all := feed("boards=" + itoa(board) + "," + itoa(other) + "," + itoa(foreign))
	if len(all.Events) != 4 || len(all.Boards) != 2 {
		t.Fatalf("all boards: %d events, boards %v; want 4 over 2", len(all.Events), all.Boards)
	}
	for _, e := range all.Events {
		if e.BoardID == foreign {
			t.Fatalf("a board A is not on leaked: %+v", e)
		}
	}
	mustStatus(t, a.do("GET", "/api/activity?boards=x", nil), 400)

	// «Прочитать всё» over both boards reads the new card too.
	mustStatus(t, a.do("POST", "/api/read-all", map[string]any{"board_ids": []int64{board, other, foreign}}), 204)
	if n := len(feed("boards=" + itoa(board) + "," + itoa(other) + "&unread=1").Events); n != 0 {
		t.Fatalf("unread after read-all: %d rows", n)
	}

	// Deleting a List records a delete for each card in it.
	mustStatus(t, b.do("DELETE", "/api/lists/"+l2, nil), 204)
	if e := feed("boards=" + itoa(board)).Events[0]; e.Type != "card_delete" || itoa(e.CardID) != kept {
		t.Fatalf("after the List's delete the newest row is %+v", e)
	}
}

func atoi(t *testing.T, s string) int64 {
	t.Helper()
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	return n
}
