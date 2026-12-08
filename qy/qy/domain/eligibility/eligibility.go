// Package eligibility checks a nominated question against rule 2 of the
// regulations: its tournament started inside the contest's window, it can no
// longer be played for rating when the shortlist is published, and nobody on
// the contest's jury or committee wrote it or edited its tournament. The
// checks are automatic and can be wrong (two people share a name), so they
// warn and do not refuse; a nominator who disagrees appeals to the admins.
package eligibility

import (
	"regexp"
	"slices"
	"strings"
)

// Kind names the rule a question fails.
type Kind string

const (
	DatesOff      Kind = "dates_off"      // the tournament started outside the window
	StillPlayable Kind = "still_playable" // it can still be played when the shortlist is out
	AuthorBarred  Kind = "author_barred"  // an author is on the jury or the committee
	EditorBarred  Kind = "editor_barred"  // an editor of the tournament is
)

// Problem is one failed rule: Who is the person it is about, Date the day.
type Problem struct {
	Kind Kind
	Who  string
	Date string
}

// Person is someone barred from authoring or editing: a juror or an admin.
// RatingID is 0 when unknown.
type Person struct {
	Name     string
	RatingID int64
}

// Window is the contest's dates, as calendar days YYYY-MM-DD.
type Window struct {
	From, To  string // the tournament must have started in [From, To]
	Shortlist string // the day the shortlist is published
}

// Tournament is what the rating site says; an empty Start means it is
// unknown and the date rules are not checked.
type Tournament struct {
	Start, End string
	Editors    []Person
	// Orgcommittee are its organisers. Check does not read them; RoleOf does.
	Orgcommittee []Person
}

// Check lists the rules the question fails.
func Check(w Window, t Tournament, authors string, barred []Person) []Problem {
	var out []Problem
	if t.Start != "" && (t.Start < w.From || t.Start > w.To) {
		out = append(out, Problem{Kind: DatesOff, Date: t.Start})
	}
	if t.End != "" && w.Shortlist != "" && t.End >= w.Shortlist {
		out = append(out, Problem{Kind: StillPlayable, Date: t.End})
	}
	chunks := authorChunks(authors)
	for _, p := range barred {
		if matchesAny(p.Name, chunks) {
			out = append(out, Problem{Kind: AuthorBarred, Who: p.Name})
		}
	}
	for _, e := range t.Editors {
		for _, p := range barred {
			if p.RatingID != 0 && p.RatingID == e.RatingID || sameName(p.Name, e.Name) {
				out = append(out, Problem{Kind: EditorBarred, Who: e.Name})
				break
			}
		}
	}
	return out
}

var (
	parensRe = regexp.MustCompile(`\([^)]*\)`)
	splitRe  = regexp.MustCompile(`[,;]|\s+и\s+`)
	wordRe   = regexp.MustCompile(`[\p{L}]+`)
)

// authorChunks splits an author line into one set of words per person,
// leaving out the towns in brackets.
func authorChunks(s string) []map[string]bool {
	var out []map[string]bool
	for _, chunk := range splitRe.Split(parensRe.ReplaceAllString(s, " "), -1) {
		if ws := words(chunk); len(ws) > 0 {
			set := map[string]bool{}
			for _, w := range ws {
				set[w] = true
			}
			out = append(out, set)
		}
	}
	return out
}

// words is a name as lowercase words, ё read as е.
func words(s string) []string {
	s = strings.ReplaceAll(strings.ToLower(s), "ё", "е")
	return wordRe.FindAllString(s, -1)
}

// matchesAny says some author is this person: every word of the name, which
// needs at least a name and a surname, is among that author's words.
func matchesAny(name string, chunks []map[string]bool) bool {
	ws := words(name)
	if len(ws) < 2 {
		return false
	}
	for _, set := range chunks {
		all := true
		for _, w := range ws {
			all = all && set[w]
		}
		if all {
			return true
		}
	}
	return false
}

func sameName(a, b string) bool {
	return matchesAny(a, authorChunks(b))
}

// IsAuthor says the author line credits the person named name.
func IsAuthor(name, authors string) bool { return matchesAny(name, authorChunks(authors)) }

// Role is how the person who nominated a question stands to it. An author, an
// editor or an organiser agreed to the shortlist by nominating the question;
// anybody else's nomination leaves the author to be asked.
type Role string

const (
	RoleAuthor    Role = "author"
	RoleEditor    Role = "editor"
	RoleOrganiser Role = "organiser"
	RoleOther     Role = "other"
	// RoleUnchecked is a nominator who is not an author, of a question whose
	// tournament the rating site could not be asked about.
	RoleUnchecked Role = "unchecked"
)

// Agrees says the nominator agreed to the shortlist for the author.
func (r Role) Agrees() bool { return r == RoleAuthor || r == RoleEditor || r == RoleOrganiser }

// Nominator is a person who nominated a question: the names they go by (in
// Telegram, on the rating site) and their rating ID, 0 when unknown.
type Nominator struct {
	Names    []string
	RatingID int64
}

// RoleOf finds the nominator among the question's authors, then among its
// editors, then among its tournament's organisers. checked is false when the
// tournament's people are unknown.
func RoleOf(n Nominator, authors string, t Tournament, checked bool) Role {
	is := func(p Person) bool {
		if n.RatingID != 0 && p.RatingID == n.RatingID {
			return true
		}
		for _, name := range n.Names {
			if sameName(name, p.Name) {
				return true
			}
		}
		return false
	}
	for _, name := range n.Names {
		if IsAuthor(name, authors) {
			return RoleAuthor
		}
	}
	switch {
	case slices.ContainsFunc(t.Editors, is):
		return RoleEditor
	case slices.ContainsFunc(t.Orgcommittee, is):
		return RoleOrganiser
	case !checked:
		return RoleUnchecked
	}
	return RoleOther
}
