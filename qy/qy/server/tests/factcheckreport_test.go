package tests

import (
	"net/http"
	"strings"
	"testing"
)

func TestTheAdminsReadEveryFactcheckOnOnePage(t *testing.T) {
	w := firstStage(t)
	w.ts.Exec(`update questions set factcheck = 'Проверено по словарю **Даля**.' where id = ?`, w.idOf("альфа"))
	page := w.get(w.admin, "/admin/contest/2026/factcheck", http.StatusOK)
	if !strings.Contains(page, "<strong>Даля</strong>") || strings.Count(page, "Править вопрос") != 1 {
		t.Error("the page should show the one written factcheck, as Markdown, with a link to its question")
	}
	if res := w.user("ex1").Get("/admin/contest/2026/factcheck"); res.Code == http.StatusOK {
		t.Error("a juror must not read the factcheck before it is published")
	}
}
