package tests

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
)

// A manager drags the fest's Games into order: the ids posted take the
// places those Games held, and a list naming a Game of another fest, or one
// twice, is refused.
func TestGamesTakeTheOrderTheyAreDraggedTo(t *testing.T) {
	t.Parallel()
	srv := newAuthTestServer(t)
	db := srv.Eng().DB
	token := createTestSession(t, srv, systemUserID(t, db))
	festID := newFest(t, db, "game-order", "Фест", systemUserID(t, db))
	var ids []int64
	for range 3 {
		resp := scopedAPIRequest(t, srv, http.MethodPost, fmt.Sprintf("/api/fest/%d/games", festID),
			map[string]any{"game_type": "od", "od_tours": 1, "od_questions": 3}, token)
		var game struct {
			ID int64 `json:"id"`
		}
		if resp.Code != http.StatusOK || json.Unmarshal(resp.Body.Bytes(), &game) != nil {
			t.Fatalf("create: %d %s", resp.Code, resp.Body.String())
		}
		ids = append(ids, game.ID)
	}
	order := func() []int64 {
		t.Helper()
		rows, err := db.Query(`select id from games where fest_id = ? order by position, id`, festID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var out []int64
		for rows.Next() {
			var id int64
			if err := rows.Scan(&id); err != nil {
				t.Fatal(err)
			}
			out = append(out, id)
		}
		return out
	}
	post := func(want int, body []int64) {
		t.Helper()
		resp := scopedAPIRequest(t, srv, http.MethodPost, fmt.Sprintf("/api/fest/%d/games/order", festID), map[string]any{"ids": body}, token)
		if resp.Code != want {
			t.Fatalf("order %v: %d %s", body, resp.Code, resp.Body.String())
		}
	}
	post(http.StatusOK, []int64{ids[2], ids[0], ids[1]})
	if got := order(); fmt.Sprint(got) != fmt.Sprint([]int64{ids[2], ids[0], ids[1]}) {
		t.Fatalf("order %v", got)
	}
	// Two of the three swap; the third keeps its place.
	post(http.StatusOK, []int64{ids[1], ids[2]})
	if got := order(); fmt.Sprint(got) != fmt.Sprint([]int64{ids[1], ids[0], ids[2]}) {
		t.Fatalf("order %v", got)
	}
	post(http.StatusBadRequest, []int64{ids[0], ids[0]})
	post(http.StatusBadRequest, []int64{ids[0], 999999})
}
