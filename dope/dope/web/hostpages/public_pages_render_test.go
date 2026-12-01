package hostpages

import (
	"net/url"
	"strings"
	"testing"

	"dope/dope/domain/view"
	"dope/dope/platform/util"
	dopeui "dope/dope/web/ui"
)

func renderPublic(t *testing.T, doc *dopeui.Doc) string {
	t.Helper()
	html, err := dopeui.Render(doc)
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	return string(html)
}

// TestPublicIndexDocTrail: / is home, so its 🏠 is the current page rather than
// a link out — and there is no "←" anywhere.
func TestPublicIndexDocTrail(t *testing.T) {
	body := renderPublic(t, IndexDoc([]FestGroup{
		{Title: "Текущие", Fests: []view.HostFest{{Slug: "kubok", Title: "Кубок Города", Dates: "15–17 мая"}}},
	}, nil))
	for _, want := range []string{
		`<nav class="crumbs"`,
		`<span class="crumb crumb-home"`, // home is not a link on the page that IS home
		`<span class="crumb u-clip-fade crumb-current" aria-current="page">Фесты</span>`,
		`href="/fest/kubok"`,
		`Кубок Города`,
		`15–17 мая`,
		`class="fest-group"`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q", want)
		}
	}
	if strings.Contains(body, "public-back") || strings.Contains(body, "←") {
		t.Error("the back link should be gone")
	}
}

func TestPublicIndexDocEmpty(t *testing.T) {
	body := renderPublic(t, IndexDoc(nil, nil))
	if !strings.Contains(body, "Нет публичных фестов.") {
		t.Error("missing the empty note")
	}
}

// TestPublicFestDocTrail: a fest hangs off home, and its markdown description
// reaches the page as markup rather than escaped text.
func TestPublicFestDocTrail(t *testing.T) {
	body := renderPublic(t, PublicFestDetailFixture())
	for _, want := range []string{
		`<a class="crumb crumb-home" href="/"`,
		`<span class="crumb u-clip-fade crumb-current" aria-current="page">Кубок Города</span>`,
		`<section class="public-description">`,
		`<p>Привет <b>мир</b></p>`,
		`href="/fest/kubok/game/od"`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q", want)
		}
	}
	if strings.Contains(body, "&lt;p&gt;") {
		t.Error("the description was escaped; it is already HTML")
	}
	if strings.Contains(body, "public-back") {
		t.Error("the back link should be gone")
	}
}

// TestIndexDocListsTheVisitorsFestsFirst: a signed-in visitor's own fests
// come first, marked as theirs, with the form that makes one; the public list
// leaves them out.
func TestIndexDocListsTheVisitorsFestsFirst(t *testing.T) {
	mine := &MyFests{
		Groups: []FestGroup{{Title: "Текущие", Fests: []view.HostFest{{ID: 7, Slug: "svoi", Title: "Свой фест"}}}},
		IDs:    map[int64]bool{7: true},
	}
	body := renderPublic(t, IndexDoc([]FestGroup{{Title: "Текущие", Fests: []view.HostFest{
		{ID: 7, Slug: "svoi", Title: "Свой фест"}, {ID: 8, Slug: "chuzhoi", Title: "Чужой фест"},
	}}}, mine))
	mineAt, otherAt := strings.Index(body, `href="/fest/svoi"`), strings.Index(body, `href="/fest/chuzhoi"`)
	if mineAt < 0 || otherAt < mineAt || strings.Count(body, `href="/fest/svoi"`) != 1 {
		t.Fatalf("own fest once and first, then the public one: %s", body)
	}
	for _, want := range []string{`class="row-mark"`, `href="/fest/new"`, `aria-label="Непубличный фест"`} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q", want)
		}
	}
	if strings.Contains(body, "непубличный") {
		t.Errorf("an unlisted fest is marked by its glyph, not in its title: %s", body)
	}
}

// TestNewFestDocKeepsWhatWasTyped: a refused creation comes back on the
// create page with its reason and the form as the visitor filled it.
func TestNewFestDocKeepsWhatWasTyped(t *testing.T) {
	form := url.Values{"title": {"Кубок"}, "start_date": {"2027-02-20"}, "is_public": {"1"}}
	body := renderPublic(t, NewFestDoc("Такой адрес уже занят.", form))
	for _, want := range []string{"Такой адрес уже занят.", `action="/fest"`, `value="Кубок"`, `value="2027-02-20"`, "checked"} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q in %s", want, body)
		}
	}
}

// TestPublicFestDocPreview: an organizer looking at the fest's page as a
// viewer gets the way back to hosting in the bar.
func TestPublicFestDocPreview(t *testing.T) {
	d := PublicFestDetail{Ref: "kubok", Title: "Кубок Города", Preview: true}
	if body := renderPublic(t, PublicFestDoc(d)); !strings.Contains(body, `class="action-icon view-switch" href="/fest/kubok"`) {
		t.Errorf("missing the switch back: %s", body)
	}
	d.Preview = false
	if body := renderPublic(t, PublicFestDoc(d)); strings.Contains(body, "view-switch") {
		t.Error("a viewer got the switch")
	}
}

func TestPublicFestDocNoGames(t *testing.T) {
	d := PublicFestDetail{Ref: "kubok", Title: "Кубок Города"}
	body := renderPublic(t, PublicFestDoc(d))
	if !strings.Contains(body, "В этом фесте пока нет игр.") {
		t.Error("missing the empty note")
	}
}

// PublicFestDetailFixture is the shared sample the trail test renders.
func PublicFestDetailFixture() *dopeui.Doc {
	return PublicFestDoc(PublicFestDetail{
		Ref:         "kubok",
		Title:       "Кубок Города",
		Dates:       "15–17 мая",
		Description: "<p>Привет <b>мир</b></p>",
		Games:       []PublicFestGame{{ID: 1, Slug: "od", Title: "ОД", URL: "/fest/kubok/game/od"}},
	})
}

// TestIndexDocBucketsByDate: the home page lists future, current, past and
// undated fests in that order, the visitor's own first in each bucket.
func TestIndexDocBucketsByDate(t *testing.T) {
	mine := &MyFests{
		Groups: []FestGroup{{Bucket: util.FestPast, Title: "Прошедшие", Fests: []view.HostFest{{ID: 1, Slug: "moi", Title: "Мой прошедший", IsPublic: true}}}},
		IDs:    map[int64]bool{1: true},
	}
	body := renderPublic(t, IndexDoc([]FestGroup{
		{Bucket: util.FestCurrent, Title: "Текущие", Fests: []view.HostFest{{ID: 2, Slug: "sei", Title: "Сейчас"}}},
		{Bucket: util.FestPast, Title: "Прошедшие", Fests: []view.HostFest{{ID: 3, Slug: "byl", Title: "Был"}}},
		{Bucket: util.FestUndated, Title: "Без даты", Fests: []view.HostFest{{ID: 4, Slug: "nikogda", Title: "Никогда"}}},
		{Bucket: util.FestFuture, Title: "Будущие", Fests: []view.HostFest{{ID: 5, Slug: "budet", Title: "Будет"}}},
	}, mine))
	last := -1
	for _, want := range []string{"Будущие", "/fest/budet", "Текущие", "/fest/sei", "Прошедшие", "/fest/moi", "/fest/byl", "Без даты", "/fest/nikogda"} {
		at := strings.Index(body, want)
		if at <= last {
			t.Fatalf("%q out of order (at %d, after %d)", want, at, last)
		}
		last = at
	}
}
