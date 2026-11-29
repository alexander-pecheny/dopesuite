// Package util holds small, stateless, dependency-light helpers shared across the
// server and the extracted leaf/handler packages: time formatting, best-effort
// JSON, slug/username validation, a SQLite unique-violation check, and the
// locale-aware alphabetical comparison used for team/name ordering. Everything
// here is pure (stdlib only, no server coupling).
package util

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"code.pecheny.me/pecheny/dopesuite/dopecore/idstr"
	"code.pecheny.me/pecheny/dopesuite/dopecore/sqlitex"
)

const (
	usernameMinLen = 2
	usernameMaxLen = 32
	slugMaxLen     = 64
)

// UtcNow returns the current time as an RFC3339 UTC string.
func UtcNow() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// MustJSON marshals value, returning "{}" on error (best-effort; callers use it
// where a malformed value should degrade gracefully rather than fail).
func MustJSON(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		return "{}"
	}
	return string(data)
}

// MaxInt returns the larger of a and b.
func MaxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// ValidateSlug checks a URL slug: 1–64 chars of [a-z0-9-], not all digits.
func ValidateSlug(slug string) error {
	if len(slug) == 0 {
		return errors.New("slug is empty")
	}
	if len(slug) > slugMaxLen {
		return errors.New("slug is longer than 64 characters")
	}
	allDigit := true
	for _, r := range slug {
		switch {
		case r >= 'a' && r <= 'z':
			allDigit = false
		case r == '-':
			allDigit = false
		case r >= '0' && r <= '9':
			// ok
		default:
			return errors.New("slug may contain only a-z, 0-9 and hyphen")
		}
	}
	if allDigit {
		return errors.New("slug cannot be all digits")
	}
	return nil
}

// ValidUsername reports whether s is a syntactically valid username
// (2–32 chars of [A-Za-z0-9_.-]).
func ValidUsername(s string) bool {
	if len(s) < usernameMinLen || len(s) > usernameMaxLen {
		return false
	}
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= 'A' && r <= 'Z':
		case r >= '0' && r <= '9':
		case r == '_' || r == '-' || r == '.':
		default:
			return false
		}
	}
	return true
}

// IsUniqueViolation reports whether err looks like a SQLite UNIQUE/constraint
// violation.
func IsUniqueViolation(err error) bool { return sqlitex.IsUniqueViolation(err) }

// AlphaKey normalizes a string for alphabetical comparison: lowercased, trimmed,
// with Cyrillic ё folded to е.
func AlphaKey(value string) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(value)), "ё", "е")
}

// CompareAlpha orders two strings by their AlphaKey, falling back to a trimmed
// raw comparison so distinct values never compare equal.
func CompareAlpha(a, b string) int {
	ak := AlphaKey(a)
	bk := AlphaKey(b)
	if ak < bk {
		return -1
	}
	if ak > bk {
		return 1
	}
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// CompareNatural orders two names the way a person reads them: runs of digits
// compare as numbers, so «Тройка 2» comes before «Тройка 10», and everything
// else as CompareAlpha does.
func CompareNatural(a, b string) int {
	ar, br := []rune(AlphaKey(a)), []rune(AlphaKey(b))
	i, j := 0, 0
	for i < len(ar) && j < len(br) {
		if unicode.IsDigit(ar[i]) && unicode.IsDigit(br[j]) {
			si, sj := i, j
			for i < len(ar) && unicode.IsDigit(ar[i]) {
				i++
			}
			for j < len(br) && unicode.IsDigit(br[j]) {
				j++
			}
			na := strings.TrimLeft(string(ar[si:i]), "0")
			nb := strings.TrimLeft(string(br[sj:j]), "0")
			if len(na) != len(nb) {
				if len(na) < len(nb) {
					return -1
				}
				return 1
			}
			if na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
			continue
		}
		if ar[i] != br[j] {
			if ar[i] < br[j] {
				return -1
			}
			return 1
		}
		i++
		j++
	}
	switch {
	case i < len(ar):
		return 1
	case j < len(br):
		return -1
	}
	return CompareAlpha(a, b)
}

// BoolToInt maps false→0, true→1 (for SQLite integer-boolean columns).
func BoolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// NullableString returns nil for an empty string, else the string (for nullable
// SQL params).
func NullableString(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// ParseOptionalInt64 parses s as int64, returning nil when empty/invalid.
func ParseOptionalInt64(s string) any {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	v, err := idstr.Parse(s)
	if err != nil {
		return nil
	}
	return v
}

// FormatFestDates renders a fest's start/end as "start — end", or one date, or "".
func FormatFestDates(start, end string) string {
	start = strings.TrimSpace(start)
	end = strings.TrimSpace(end)
	switch {
	case start == "" && end == "":
		return ""
	case start != "" && end != "" && start != end:
		return start + " — " + end
	case start != "":
		return start
	default:
		return end
	}
}

var festMonthsGenitive = [...]string{
	"января", "февраля", "марта", "апреля", "мая", "июня",
	"июля", "августа", "сентября", "октября", "ноября", "декабря",
}

// parseFestYMD parses a "YYYY-MM-DD" date, returning the components and whether
// it is a valid calendar date.
func parseFestYMD(s string) (year, month, day int, ok bool) {
	s = strings.TrimSpace(s)
	if len(s) < len(time.DateOnly) {
		return 0, 0, 0, false
	}
	t, err := time.Parse(time.DateOnly, s[:len(time.DateOnly)])
	if err != nil {
		return 0, 0, 0, false
	}
	return t.Year(), int(t.Month()), t.Day(), true
}

// HumanizeFestDates renders a fest's start/end as a Russian human-readable date
// range, e.g. "13–14 июня", "31 июля — 1 августа", or "5 марта". The year is
// appended only when it differs from currentYear (e.g. "5 марта 2025"). Dates
// must be "YYYY-MM-DD"; on a parse failure it falls back to FormatFestDates.
func HumanizeFestDates(start, end string, currentYear int) string {
	sy, sm, sd, sok := parseFestYMD(start)
	ey, em, ed, eok := parseFestYMD(end)
	switch {
	case !sok && !eok:
		return FormatFestDates(start, end)
	case sok && !eok:
		ey, em, ed, eok = sy, sm, sd, true
	case !sok && eok:
		sy, sm, sd, sok = ey, em, ed, true
	}

	day := humanFestDay
	// Single date.
	if sy == ey && sm == em && sd == ed {
		return day(sy, sm, sd, sy != currentYear)
	}
	// Cross-year range: spell the year on both sides.
	if sy != ey {
		return day(sy, sm, sd, true) + " — " + day(ey, em, ed, true)
	}
	yearSuffix := ""
	if sy != currentYear {
		yearSuffix = fmt.Sprintf(" %d", sy)
	}
	// Same month: "13–14 июня".
	if sm == em {
		return fmt.Sprintf("%d–%d %s%s", sd, ed, festMonthsGenitive[sm-1], yearSuffix)
	}
	// Same year, different month: "31 июля — 1 августа".
	return day(sy, sm, sd, false) + " — " + day(ey, em, ed, false) + yearSuffix
}

// humanFestDay writes one date as "5 марта", with the year after it when
// withYear.
func humanFestDay(y, m, d int, withYear bool) string {
	out := fmt.Sprintf("%d %s", d, festMonthsGenitive[m-1])
	if withYear {
		out += fmt.Sprintf(" %d", y)
	}
	return out
}

// Fest date buckets returned by ClassifyFestDate.
const (
	FestCurrent = iota
	FestFuture
	FestPast
	FestUndated
)

// FestBuckets are the date buckets in the order the home page lists them.
var FestBuckets = []int{FestFuture, FestCurrent, FestPast, FestUndated}

// ClassifyFestDate buckets a fest by its start/end ("YYYY-MM-DD") relative to
// today: FestCurrent when start <= today <= end, FestFuture when it starts
// after today, FestUndated when it has no date at all, otherwise FestPast.
// An empty start falls back to end and vice-versa.
func ClassifyFestDate(start, end, today string) int {
	start = strings.TrimSpace(start)
	end = strings.TrimSpace(end)
	if start == "" {
		start = end
	}
	if end == "" {
		end = start
	}
	switch {
	case start == "":
		return FestUndated
	case start <= today && today <= end:
		return FestCurrent
	case start > today:
		return FestFuture
	default:
		return FestPast
	}
}

// MaxInt64 returns the larger of two int64 values.
func MaxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

// NullableInt64 maps a zero value to a SQL NULL and any other value to itself.
func NullableInt64(value int64) any {
	if value == 0 {
		return nil
	}
	return value
}
