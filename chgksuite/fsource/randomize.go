package fsource

import (
	"math/rand"
	"slices"
)

// Randomize is `--randomize`: shuffle the document and renumber the questions
// 1..N. chgksuite shuffles the WHOLE structure, headings and meta included, so
// they end up scattered among the questions — a quirk, but the flag exists to
// re-order a package for testing, where nothing else is in it.
//
// A document with file breaks is the exception: there only the questions move,
// and each stays in its own part.
func Randomize(d Doc, r *rand.Rand) {
	if hasFileBreak(d) {
		start := 0
		for end := 0; end <= len(d); end++ {
			if end < len(d) && d[end].Type != "filebreak" {
				continue
			}
			var positions []int
			for i := start; i < end; i++ {
				if d[i].Type == "Question" {
					positions = append(positions, i)
				}
			}
			questions := make([]Pair, len(positions))
			for i, p := range positions {
				questions[i] = d[p]
			}
			r.Shuffle(len(questions), func(i, j int) { questions[i], questions[j] = questions[j], questions[i] })
			for i, p := range positions {
				d[p] = questions[i]
			}
			start = end + 1
		}
	} else {
		r.Shuffle(len(d), func(i, j int) { d[i], d[j] = d[j], d[i] })
	}
	n := 1
	for _, el := range d {
		if q, ok := el.Content.(*Question); ok && el.Type == "Question" {
			q.Set("number", n)
			n++
		}
	}
}

func hasFileBreak(d Doc) bool {
	for _, p := range d {
		if p.Type == "filebreak" {
			return true
		}
	}
	return false
}

// fileHeaders are the elements every part of a split package repeats: its
// title, its editors and its preamble.
var fileHeaders = map[string]bool{"heading": true, "editor": true, "preamble": true}

// SplitFiles is composer.split_files: the package cut at its file breaks into
// the documents --split_files writes. A part with no question in it joins the
// part before it instead. Each part after the first opens with the title,
// editors and preamble the package had declared before it began, unless it
// declares its own.
func SplitFiles(d Doc) []Doc {
	var parts []Doc
	var headers, inherited []Pair // the latest of each kind, in the order last set
	var current Doc
	for _, el := range d {
		if el.Type == "filebreak" {
			if hasQuestion(current) {
				parts = append(parts, withInheritedHeaders(current, inherited))
				current = nil
				inherited = slices.Clone(headers)
			}
			continue
		}
		if fileHeaders[el.Type] {
			headers = slices.DeleteFunc(headers, func(h Pair) bool { return h.Type == el.Type })
			headers = append(headers, el)
		}
		current = append(current, el)
	}
	switch {
	case hasQuestion(current):
		parts = append(parts, withInheritedHeaders(current, inherited))
	case len(parts) > 0:
		parts[len(parts)-1] = append(parts[len(parts)-1], current...)
	}
	if len(parts) == 0 {
		var whole Doc
		for _, el := range d {
			if el.Type != "filebreak" {
				whole = append(whole, el)
			}
		}
		parts = []Doc{whole}
	}
	return parts
}

func hasQuestion(d Doc) bool {
	for _, el := range d {
		if el.Type == "Question" {
			return true
		}
	}
	return false
}

// withInheritedHeaders puts the inherited headers a part does not open with of
// its own in front of it, or right after its own title when it has one.
func withInheritedHeaders(part Doc, inherited []Pair) Doc {
	n := 0
	supplied := map[string]bool{}
	for n < len(part) && fileHeaders[part[n].Type] {
		supplied[part[n].Type] = true
		n++
	}
	var missing Doc
	for _, h := range inherited {
		if !supplied[h.Type] {
			missing = append(missing, h)
		}
	}
	if supplied["heading"] {
		return slices.Concat(part[:n], missing, part[n:])
	}
	return slices.Concat(missing, part)
}
