package tests

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestTheAdminsReadEveryDraftFactcheckOnOnePage(t *testing.T) {
	w := firstStage(t)
	w.ts.Exec(`update questions set factcheck_draft = 'Даты сходятся с **Далем**.', factcheck_verdict = 'ok' where id = ?`, w.idOf("альфа"))
	w.ts.Exec(`update questions set factcheck_draft = 'Год указан неверно.', factcheck_verdict = 'serious', factcheck_verdict_why = 'Не тот год.' where id = ?`, w.idOf("бета"))
	ex1 := w.user("ex1")
	page := w.get(w.admin, "/admin/contest/2026/factcheck", http.StatusOK)
	if !strings.Contains(page, "<strong>Далем</strong>") || !strings.Contains(page, "Не тот год.") {
		t.Error("the page should show each draft, as Markdown, and the verdict's reason")
	}
	if strings.Index(page, "Год указан неверно") > strings.Index(page, "Даты сходятся") {
		t.Error("a serious verdict should come before a fine one")
	}
	if only := w.get(w.admin, "/admin/contest/2026/factcheck?verdict=serious", http.StatusOK); strings.Contains(only, "Даты сходятся") {
		t.Error("the serious filter should leave the fine question out")
	}
	w.post(w.admin, "/admin/question/"+w.idOf("бета")+"/factcheck", url.Values{"factcheck": {"Год другой."}, "back": {"verdict=serious"}}, http.StatusSeeOther)
	if n := w.count(`select count(*) from questions where factcheck = 'Год другой.' and factcheck_draft = 'Год указан неверно.'`); n != 1 {
		t.Error("saving the factcheck should keep the draft")
	}
	if res := ex1.Get("/admin/contest/2026/factcheck"); res.Code == http.StatusOK {
		t.Error("a juror must not read the drafts")
	}
	if strings.Contains(w.get(ex1, "/2026/vote", http.StatusOK), "Год указан неверно") {
		t.Error("the jury must never see a draft")
	}
}
