package tests

import (
	"net/http"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"testing"

	qyserver "qy/qy/server"
)

// The shortlist has exactly as many places as the rules give each jury. When
// questions tie at the cut, the expert jury marks them from 1 to 10 in a
// tie-break round during the factcheck, and the shortlist cannot be frozen
// until the round settles the tie.

// tiedWorld is a contest in its factcheck where альфа is through by the expert
// jury and бета and гамма tie for the last place. Nobody likes дельта and
// эпсилон; more votes, cast before the factcheck, come from more.
func tiedWorld(t *testing.T, more ...func(w *world, id map[string]string)) (w *world, ex1, ex2 *qyserver.Client, id map[string]string) {
	w = newWorld(t)
	w.ts.SetNow(day(t, "2026-11-10", 12))
	answers := []string{"альфа", "бета", "гамма", "дельта", "эпсилон"}
	texts := map[int]string{}
	for i, a := range answers {
		texts[i+1] = pasted("Вопрос про "+a+".", a, "Алиса")
	}
	w.post(w.user("alice"), "/2026/nominate", slots("101", texts), http.StatusSeeOther)
	w.ts.SetNow(day(t, "2026-11-24", 12))
	w.post(w.admin, "/admin/contest/2026/deal", nil, http.StatusSeeOther)
	w.ts.Exec(`update questions set status = 'approved'`)
	w.ts.Exec(`update contests set expert_cutoff = 2, people_cutoff = 0`)
	w.post(w.admin, "/admin/contest/2026/portions/1/check", nil, http.StatusSeeOther)
	for _, h := range []string{"ex1", "ex2"} {
		w.post(w.admin, "/admin/contest/2026/jurors", url.Values{"name": {h}, "telegram": {h}, "kind": {"expert"}}, http.StatusSeeOther)
	}
	ex1, ex2 = w.user("ex1"), w.user("ex2")
	id = map[string]string{}
	for _, a := range answers {
		id[a] = strconv.FormatInt(w.questionID(a), 10)
	}
	// альфа is through; бета and гамма tie for the last place.
	w.post(ex1, "/2026/vote", url.Values{"portion": {"1"}, "like": {id["альфа"], id["бета"]}}, http.StatusSeeOther)
	w.post(ex2, "/2026/vote", url.Values{"portion": {"1"}, "like": {id["альфа"], id["гамма"]}}, http.StatusSeeOther)
	for _, f := range more {
		f(w, id)
	}
	w.ts.SetNow(day(t, "2027-01-02", 12))
	return w, ex1, ex2, id
}

func TestATieAtTheCutGoesToATieBreakRound(t *testing.T) {
	w, ex1, ex2, id := tiedWorld(t)
	report := w.get(w.admin, "/admin/contest/2026/stage1", http.StatusOK)
	if strings.Count(report, "Ничья, дополнительный тур") != 2 || !strings.Contains(report, "Ничья пока не разрешена") {
		t.Error("the report should show the tie and that it is open")
	}
	w.post(w.admin, "/admin/contest/2026/freeze", nil, http.StatusBadRequest)

	w.ts.Exec(`update questions set factcheck = 'Проверено по словарю.'`)
	page := w.get(ex1, "/2026/vote", http.StatusOK)
	if strings.Count(page, `name="mark`+id["бета"]+`"`) != 10 || strings.Contains(page, `name="mark`+id["альфа"]+`"`) {
		t.Error("the expert should mark the two tied questions, and only them")
	}
	if strings.Contains(page, "Проверено по словарю") {
		t.Error("the tie-break round shows the factcheck before it is published")
	}
	mark := func(b, g int) url.Values {
		return url.Values{"mark" + id["бета"]: {strconv.Itoa(b)}, "mark" + id["гамма"]: {strconv.Itoa(g)}, "mark" + id["альфа"]: {"10"}}
	}
	w.post(ex1, "/2026/vote/tiebreak", mark(4, 9), http.StatusSeeOther)
	if n := w.count(`select count(*) from tiebreak_scores where question_id = ?`, id["альфа"]); n != 0 {
		t.Error("a mark for a question that is not tied was saved")
	}
	w.post(ex2, "/2026/vote/tiebreak", url.Values{"mark" + id["бета"]: {"5"}}, http.StatusSeeOther)
	// ex2's ballot leaves гамма unmarked, so only ex1's counts, and гамма wins.
	report = w.get(w.admin, "/admin/contest/2026/stage1", http.StatusOK)
	if !strings.Contains(report, "1 из 2") || !strings.Contains(report, "ничья разрешена") ||
		!strings.Contains(report, "По экспертному жюри, после дополнительного тура") {
		t.Error("the report should count ex1's ballot and settle the tie")
	}
	w.post(w.admin, "/admin/contest/2026/freeze", nil, http.StatusSeeOther)
	if n := w.count(`select count(*) from shortlist`); n != 2 {
		t.Fatalf("shortlist: %d questions, want 2", n)
	}
	if n := w.count(`select count(*) from shortlist where question_id = ?`, id["гамма"]); n != 1 {
		t.Error("гамма won the round and should be on the shortlist")
	}
	if page := w.get(ex1, "/2026/vote", http.StatusOK); strings.Contains(page, `name="mark`) {
		t.Error("a frozen shortlist has no tie-break round")
	}
	w.post(w.user("pe"), "/2026/vote/tiebreak", nil, http.StatusForbidden)
}

// Each jury breaks the tie at its own cut. The people's tie depends on which
// questions the experts take, so the people's jury marks it only once an
// admin has closed the experts' round.
func TestThePeoplesJuryBreaksItsOwnTie(t *testing.T) {
	var pe1 *qyserver.Client
	w, ex1, _, id := tiedWorld(t, func(w *world, id map[string]string) {
		w.ts.Exec(`update contests set people_cutoff = 1`)
		w.ts.Exec(`update questions set published = 1`)
		for i, other := range []string{"дельта", "эпсилон"} {
			h := "pe" + strconv.Itoa(i+1)
			w.post(w.admin, "/admin/contest/2026/jurors", url.Values{"name": {h}, "telegram": {h}, "kind": {"people"}}, http.StatusSeeOther)
			pe := w.user(h)
			w.post(pe, "/2026/vote", url.Values{"portion": {"1"}, "like": {id["гамма"], id[other]}}, http.StatusSeeOther)
			if pe1 == nil {
				pe1 = pe
			}
		}
	})
	marks := func(page string) (out []string) {
		for _, a := range []string{"альфа", "бета", "гамма", "дельта", "эпсилон"} {
			if strings.Contains(page, `name="mark`+id[a]+`"`) {
				out = append(out, a)
			}
		}
		return out
	}
	if got := marks(w.get(ex1, "/2026/vote", http.StatusOK)); !reflect.DeepEqual(got, []string{"бета", "гамма"}) {
		t.Errorf("the experts mark %v, want only their own tie", got)
	}
	if got := marks(w.get(pe1, "/2026/vote", http.StatusOK)); got != nil {
		t.Errorf("the people's round is open before the experts' closes: %v", got)
	}
	w.post(pe1, "/2026/vote/tiebreak", url.Values{"mark" + id["дельта"]: {"9"}}, http.StatusBadRequest)
	w.post(w.admin, "/admin/contest/2026/expert-round/close", nil, http.StatusBadRequest)

	// гамма wins the experts' tie, so дельта and эпсилон stay tied at the people's cut.
	w.post(ex1, "/2026/vote/tiebreak", url.Values{"mark" + id["бета"]: {"4"}, "mark" + id["гамма"]: {"9"}}, http.StatusSeeOther)
	w.post(w.admin, "/admin/contest/2026/factcheck/publish", nil, http.StatusBadRequest)
	w.post(w.admin, "/admin/contest/2026/expert-round/close", nil, http.StatusSeeOther)
	w.post(ex1, "/2026/vote/tiebreak", url.Values{"mark" + id["бета"]: {"9"}, "mark" + id["гамма"]: {"1"}}, http.StatusBadRequest)
	if got := marks(w.get(pe1, "/2026/vote", http.StatusOK)); !reflect.DeepEqual(got, []string{"дельта", "эпсилон"}) {
		t.Errorf("the people mark %v, want their tie", got)
	}
	w.post(pe1, "/2026/vote/tiebreak", url.Values{"mark" + id["дельта"]: {"9"}, "mark" + id["эпсилон"]: {"3"}}, http.StatusSeeOther)
	w.post(w.admin, "/admin/contest/2026/factcheck/publish", nil, http.StatusSeeOther)
	if n := w.count(`select people_rank from factcheck_set where question_id = ?`, id["дельта"]); n != 1 {
		t.Errorf("дельта has place %d in the people's round, want 1", n)
	}
}

// Publishing the factcheck closes the round: the marks stand, a withdrawn like
// moves the next question of the preliminary shortlist up, and a cut the round
// cannot make is undefined.
func TestPublishingTheFactcheckClosesTheRound(t *testing.T) {
	w, ex1, ex2, id := tiedWorld(t)
	w.post(w.admin, "/admin/contest/2026/factcheck/publish", nil, http.StatusBadRequest)
	w.post(ex1, "/2026/vote/tiebreak", url.Values{"mark" + id["бета"]: {"4"}, "mark" + id["гамма"]: {"9"}}, http.StatusSeeOther)
	w.post(w.admin, "/admin/contest/2026/factcheck/publish", nil, http.StatusSeeOther)
	if n := w.count(`select count(*) from factcheck_set`); n != 3 {
		t.Errorf("factcheck set: %d questions, want 3", n)
	}
	if page := w.get(ex1, "/2026/vote", http.StatusOK); strings.Contains(page, `name="mark`) {
		t.Error("the round is still open after the factcheck is published")
	}
	w.post(ex2, "/2026/vote/tiebreak", url.Values{"mark" + id["бета"]: {"9"}, "mark" + id["гамма"]: {"1"}}, http.StatusBadRequest)

	// гамма won the round and loses its only like; бета moves up.
	w.post(ex2, "/2026/vote", url.Values{"like": {id["альфа"]}}, http.StatusSeeOther)
	w.post(w.admin, "/admin/contest/2026/freeze", nil, http.StatusSeeOther)
	if n := w.count(`select count(*) from shortlist where question_id in (?, ?)`, id["альфа"], id["бета"]); n != 2 {
		t.Error("бета should have moved up to the place гамма left")
	}
	w.post(w.admin, "/admin/contest/2026/unfreeze", nil, http.StatusSeeOther)

	// With бета's like gone too, nothing in the set can fill the place.
	w.post(ex1, "/2026/vote", url.Values{"like": {id["альфа"]}}, http.StatusSeeOther)
	if report := w.get(w.admin, "/admin/contest/2026/stage1", http.StatusOK); !strings.Contains(report, "Не определено") {
		t.Error("the report should call the missing place undefined")
	}
	w.post(w.admin, "/admin/contest/2026/freeze", nil, http.StatusBadRequest)
}
