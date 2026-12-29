package tests

import (
	"archive/zip"
	"bytes"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

// An admin off the juries reads the first stage as an expert juror whose
// likes count nowhere; a juror downloads what they liked as a .docx; the
// admins see who has voted in which portion.

// firstStage is a contest in its first stage with both portions of two
// questions open, and an expert juror, ex1.
func firstStage(t *testing.T) *world {
	w := newWorld(t)
	w.ts.SetNow(day(t, "2026-11-10", 12))
	w.post(w.user("alice"), "/2026/nominate", slots("101", map[int]string{
		1: pasted("Вопрос про альфу.", "альфа", "Алиса"),
		2: pasted("Вопрос про бету.", "бета", "Алиса"),
		3: pasted("Вопрос про гамму.", "гамма", "Алиса"),
	}), http.StatusSeeOther)
	w.ts.SetNow(day(t, "2026-11-24", 12))
	w.post(w.admin, "/admin/contest/2026/deal", nil, http.StatusSeeOther)
	w.ts.Exec(`update questions set status = 'approved'`)
	w.ts.Exec(`update contests set portion_size = 2`)
	w.post(w.admin, "/admin/contest/2026/portions/1/check", nil, http.StatusSeeOther)
	w.post(w.admin, "/admin/contest/2026/portions/2/check", nil, http.StatusSeeOther)
	w.ts.SetNow(day(t, "2026-11-28", 12))
	w.post(w.admin, "/admin/contest/2026/jurors", url.Values{"name": {"Ася"}, "telegram": {"ex1"}, "kind": {"expert"}}, http.StatusSeeOther)
	return w
}

func (w *world) idOf(answer string) string { return strconv.FormatInt(w.questionID(answer), 10) }

func TestAnAdminOffTheJuryVotesForNothing(t *testing.T) {
	w := firstStage(t)
	page := w.get(w.admin, "/2026/vote?portion=1", http.StatusOK)
	if !strings.Contains(page, "нигде не учитываются") || !strings.Contains(page, `name="like"`) {
		t.Fatal("an admin should see the portion with a note that their likes do not count")
	}
	w.post(w.admin, "/2026/vote", url.Values{"portion": {"1"}, "like": {w.idOf("альфа"), w.idOf("бета"), w.idOf("гамма")}}, http.StatusSeeOther)
	if n := w.count(`select count(*) from likes`); n == 0 {
		t.Fatal("the admin's likes should be kept, so the pages can be clicked through")
	}
	for _, a := range []string{"альфа", "бета", "гамма"} {
		if p := expertPoints(t, w, a); p != "0" {
			t.Errorf("%s has %s expert points from an admin's likes", a, p)
		}
	}
	if strings.Contains(w.get(w.user("bob"), "/2026/vote", http.StatusOK), `name="like"`) {
		t.Error("a person off the juries who is no admin should not see the questions")
	}
}

func TestAJurorDownloadsTheQuestionsTheyLiked(t *testing.T) {
	w := firstStage(t)
	ex1 := w.user("ex1")
	w.post(ex1, "/2026/vote", url.Values{"portion": {"1"}, "like": {w.idOf("альфа"), w.idOf("бета"), w.idOf("гамма")}}, http.StatusSeeOther)
	w.post(ex1, "/2026/vote", url.Values{"portion": {"2"}, "like": {w.idOf("альфа"), w.idOf("бета"), w.idOf("гамма")}}, http.StatusSeeOther)
	w.post(ex1, "/2026/vote", url.Values{"portion": {"liked"}, "like": {w.idOf("альфа"), w.idOf("бета")}, "favourite": {w.idOf("бета")}}, http.StatusSeeOther)
	if !strings.Contains(w.get(ex1, "/2026/vote?portion=liked", http.StatusOK), `href="/2026/vote/liked.docx"`) {
		t.Error("the liked tab should offer the download")
	}

	res := ex1.Get("/2026/vote/liked.docx")
	if res.Code != http.StatusOK || !strings.Contains(res.Header().Get("Content-Disposition"), "qy2026_liked.docx") {
		t.Fatalf("download: %d %q", res.Code, res.Header().Get("Content-Disposition"))
	}
	doc := documentXML(t, res.Body.Bytes())
	for _, want := range []string{"Понравившиеся вопросы", "Вопрос про альфу.", "бета"} {
		if !strings.Contains(doc, want) {
			t.Errorf("the document has no %q", want)
		}
	}
	if strings.Contains(doc, "гамма") || strings.Contains(doc, "Алиса") {
		t.Error("the document should hold only the liked questions, without their authors")
	}
	betaQY := "QY" + strconv.Itoa(w.count(`select qy from questions where json_extract(orig, '$.answer') = 'бета'`))
	if strings.Count(doc, "★") != 1 || !strings.Contains(doc, betaQY+" ★") {
		t.Errorf("the favourite's number should carry the one star, %s ★", betaQY)
	}
	w.get(w.user("bob"), "/2026/vote/liked.docx", http.StatusForbidden)
}

func documentXML(t *testing.T, b []byte) string {
	t.Helper()
	z, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		t.Fatal(err)
	}
	f, err := z.Open("word/document.xml")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	x, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	return string(x)
}

func TestTheVotesPageShowsWhoVotedInEachPortion(t *testing.T) {
	w := firstStage(t)
	w.post(w.admin, "/admin/contest/2026/jurors", url.Values{"name": {"Молчун"}, "telegram": {"ex2"}, "kind": {"expert"}}, http.StatusSeeOther)
	ex1 := w.user("ex1")
	w.post(ex1, "/2026/vote", url.Values{"portion": {"1"}, "like": {w.idOf("альфа"), w.idOf("бета"), w.idOf("гамма")}}, http.StatusSeeOther)
	first, second := strconv.Itoa(w.count(`select id from questions where qy = 1`)), strconv.Itoa(w.count(`select id from questions where qy = 2`))
	w.post(ex1, "/2026/vote", url.Values{"portion": {"liked"}, "like": {first, second}, "favourite": {first}}, http.StatusSeeOther)
	page := w.get(w.admin, "/admin/contest/2026/votes", http.StatusOK)
	table, _, _ := strings.Cut(page[strings.Index(page, "Кто проголосовал"):], "</table>")
	_, ex1Row, _ := strings.Cut(table, "Ася")
	ex1Row, _, _ = strings.Cut(ex1Row, "</tr>")
	_, ex2Row, _ := strings.Cut(table, "Молчун")
	ex2Row, _, _ = strings.Cut(ex2Row, "</tr>")
	if !strings.Contains(ex1Row, ">2</td>") || !strings.Contains(ex1Row, ">—</td>") {
		t.Errorf("ex1 liked two in the first portion and none in the second: %s", ex1Row)
	}
	if strings.Count(ex2Row, ">—</td>") != 3 {
		t.Errorf("ex2 has not voted anywhere nor picked a favourite: %s", ex2Row)
	}
	if !strings.Contains(ex1Row, ">★</td>") || strings.Contains(ex2Row, "★") {
		t.Errorf("only ex1 picked a favourite: %s | %s", ex1Row, ex2Row)
	}
}

// A juror who read a portion and liked nothing in it says so, and the votes
// page tells them apart from one who has not read it. A like takes it back.
func TestAJurorSaysTheyLikedNothingInAPortion(t *testing.T) {
	w := firstStage(t)
	ex1 := w.user("ex1")
	if page := w.get(ex1, "/2026/vote?portion=2", http.StatusOK); !strings.Contains(page, "Ничего из этой порции не понравилось") {
		t.Fatal("a portion with no like should end with the liked-nothing toggle")
	}
	w.post(ex1, "/2026/vote", url.Values{"portion": {"2"}, "none": {"1"}}, http.StatusSeeOther)
	progress := func() string {
		page := w.get(w.admin, "/admin/contest/2026/votes", http.StatusOK)
		table, _, _ := strings.Cut(page[strings.Index(page, "Кто проголосовал"):], "</table>")
		_, row, _ := strings.Cut(table, "Ася")
		row, _, _ = strings.Cut(row, "</tr>")
		return row
	}
	if row := progress(); !strings.Contains(row, ">—</td>") || !strings.Contains(row, ">0</td>") {
		t.Errorf("portion 1 is unread and portion 2 read with nothing liked: %s", row)
	}
	w.post(ex1, "/2026/vote", url.Values{"portion": {"2"}, "none": {"1"}, "like": {strconv.Itoa(w.count(`select id from questions where qy = 3`))}}, http.StatusSeeOther)
	if n := w.count(`select count(*) from portion_passes`); n != 0 {
		t.Errorf("a like should clear the liked-nothing mark, %d left", n)
	}
	if row := progress(); !strings.Contains(row, ">1</td>") || strings.Contains(row, ">0</td>") {
		t.Errorf("portion 2 has one like now: %s", row)
	}
	if page := w.get(ex1, "/2026/vote?portion=2", http.StatusOK); !strings.Contains(page, "hidden data-none-liked") {
		t.Error("a portion with a like should hide the toggle")
	}
}
