package tests

import (
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"qy/qy/platform/rating"
	qyserver "qy/qy/server"
)

// The first-stage report names each question's author, with their Telegram
// handle when some user is them, and says of each person who nominated a
// question on the shortlist whether they are its author, an editor or an
// organiser of its tournament, or somebody else, whose nomination leaves the
// author to be asked.

func TestTheReportSaysWhoToAskAboutTheShortlist(t *testing.T) {
	w := newWorld(t)
	// The report asks buff, not the rating site, who edited and organised a
	// tournament.
	w.ts.SetBuff(qyserver.BuffTournaments{
		Buff: qyserver.Buff{101: "Алиса Альфова", 202: "Борис Редактор", 303: "Ольга Оргова", 404: "Глеб Третий", 505: "Пётр Посторонний"},
		Tournaments: rating.Fixed{12345: {
			Editors:      []rating.Person{{ID: 202, Name: "Борис Редактор"}},
			Orgcommittee: []rating.Person{{ID: 303, Name: "Ольга Оргова"}},
		}},
	})
	w.ts.SetRating(rating.Fixed{12345: {Start: "2025-09-01", End: "2025-09-02"}})
	w.ts.SetNow(day(t, "2026-11-10", 12))
	authors := map[string]string{"альфа": "Алиса Альфова (Москва)", "бета": "Вера Вторая", "гамма": "Галина Гаммова", "дельта": "Глеб Третий"}
	nominate := func(handle, ratingID, answer string) {
		w.post(w.user(handle), "/2026/nominate", slots(ratingID, map[int]string{1: pasted("Вопрос про "+answer+".", answer, authors[answer])}), http.StatusSeeOther)
	}
	nominate("alice", "101", "альфа")
	nominate("boris", "202", "бета")
	nominate("olga", "303", "гамма")
	// Пётр also nominated Алиса's question, which she nominated herself.
	w.post(w.user("petr"), "/2026/nominate", slots("505", map[int]string{1: pasted("Вопрос про дельта.", "дельта", authors["дельта"]), 2: pasted("Вопрос про альфа.", "альфа", authors["альфа"])}), http.StatusSeeOther)
	w.ts.Exec(`update questions set merged_into = (select min(id) from questions where json_extract(orig, '$.answer') = 'альфа') where id = (select max(id) from questions where json_extract(orig, '$.answer') = 'альфа')`)
	// Глеб has logged in once and given his rating ID, so his handle is known.
	w.ts.Exec(`update users set rating_id = 404 where id = ?`, w.ts.AddUser("gleb3"))
	w.ts.SetNow(day(t, "2026-11-24", 12))
	w.post(w.admin, "/admin/contest/2026/deal", nil, http.StatusSeeOther)
	for _, a := range []string{"альфа", "бета", "гамма", "дельта"} {
		id := strconv.FormatInt(w.questionID(a), 10)
		w.post(w.admin, "/admin/question/"+id, url.Values{"status": {"approved"}, "text": {"Т " + a}, "answer": {a}, "author": {authors[a]}, "tournament_id": {"12345"}, "pin": {"add"}}, http.StatusSeeOther)
	}
	report := w.get(w.admin, "/admin/contest/2026/stage1", http.StatusOK)
	for _, want := range []string{
		"Алиса Альфова (Москва)", "Автор вопроса", "Редактор тура", "Оргкомитет турнира",
		"Не автор и не организатор", `href="https://t.me/gleb3"`, `href="https://t.me/petr"`, "и ещё 1",
	} {
		if !strings.Contains(report, want) {
			t.Errorf("the report lacks %q", want)
		}
	}
	if strings.Contains(report, "нет в buff") {
		t.Error("buff knows the tournament")
	}
	if strings.Count(report, "Не автор и не организатор") != 1 {
		t.Error("only petr's nomination should leave the author to be asked")
	}
	id := strconv.FormatInt(w.questionID("альфа"), 10)
	w.post(w.admin, "/admin/question/"+id, url.Values{"status": {"approved"}, "text": {"Т альфа"}, "answer": {"альфа"}, "author": {authors["альфа"]}, "tournament_id": {"999"}, "pin": {"add"}}, http.StatusSeeOther)
	if report := w.get(w.admin, "/admin/contest/2026/stage1", http.StatusOK); !strings.Contains(report, "Турнира 999 нет в buff") {
		t.Error("a tournament buff lacks should say so")
	}
}
