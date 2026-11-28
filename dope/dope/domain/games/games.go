// Package games is the registry of formats and everything each one is: the
// canonical game_type codes, a Definition per format with its Protocol, and
// the format's document, arithmetic and default schemes. A format lives in
// its own files — <format>.go for the document and its arithmetic,
// <format>_protocol.go for its registration and Protocol — so it is read and
// changed in one place. Rather than scattering `switch gameType` blocks and
// bare "ek"/"od"/"ksi" string literals across the handler, export and import
// code, generic server code consults the registry defined here (ADR-0027).
//
// The package depends on the Catalog, structure (the slot outcomes a Protocol
// scores into) and storage/store (EK's blob and the facts the store learns at
// registration), and never on the server, database or HTTP layers.
package games

import (
	"encoding/json"
)

// Canonical game_type codes as stored in the games.game_type column.
const (
	EK     = "ek"     // erudit-quartet (bracket of small matches)
	ES     = "es"     // erudit-sextet — EK's bout with up to three players on a theme
	OD     = "od"     // ChGK — team quiz with one-minute rounds
	KSI    = "ksi"    // team jeopardy
	SI     = "si"     // individual jeopardy — players at the table, not teams
	Brain  = "brain"  // brain-ring — head-to-head buzzer matches
	Multi  = "multi"  // multi — several minigames in one sitting
	Troika = "troika" // troika — a match of two troikas over themes of three questions
	Hamsa  = "hamsa"  // hamsa — four-seat bouts of five game rounds, the last one played on a bet
	KD     = "kd"     // friendship cup — an OD whose tables reshuffle their players every tour
	MP     = "mp"     // minefield — an OD where a wrong answer costs points
)

// Default is the game type assumed when a game has none recorded.
const Default = EK

// Definition is everything the code outside the registry may ask about a
// format. A format is added by writing its Definition, with its Protocol, and
// listing it in the registry; no other code names a format by its code
// (ADR-0027). A fact about the document a bout holds belongs on the Protocol;
// a fact about the Game's place in the fest — what it seats, how it is
// created, edited, rostered, exported and journaled — belongs here.
type Definition struct {
	Code  string // canonical game_type value
	Label string // short display label (Russian)
	// Title is the name the creation form offers the format under, and the
	// title a new Game of it takes when the host gives none.
	Title string
	// Individual reports whether a Participant of this format is one player
	// rather than a team (individual SI). It decides what the game draws its
	// Participants from and how the UI names them.
	Individual bool
	// Troikas reports whether the format seats troikas (CONTEXT.md, Assembled team)
	// rather than fest teams: its seeds, its roster tab and its division-driven
	// entrant list all read the fest's troikas.
	Troikas bool
	// Page is the compiled page a Game of this type is served on, and Init the
	// payload it boots from. Individual SI borrows EK's page for its bracket —
	// stage tabs, reseeds, matches — not KSI's blank: a seat of one player has
	// no per-theme player cell, so the page draws it as one row where a team's
	// takes two.
	Page string
	// EKBout reports whether the format plays EK's bout: twelve themes of five
	// questions at 10..50, edited on EK's page, with a team's game roster kept
	// in game_team_players. It is not the same
	// fact as the Protocol's TeamBlob, which only says the document is keyed by
	// Participant: an individual SI game has a team blob but no EK bout.
	EKBout bool
	// Flat reports a flat Game: one Match whose document seats the whole fest
	// roster (or, in a friendship cup, its tables), built from the format's own
	// knobs on the creation form. It has no way to seat a chosen few, so it
	// refuses a chosen entrant list. Every other format is a Structure
	// described by a scheme and keeps an entrant list (ADR-0023).
	Flat bool
	// HandRoster reports whether the host may keep a team's roster by hand
	// for one Game (CONTEXT.md, Game roster): the buzzer formats that seat
	// teams, and KSI. Its Protocol must say which players a bout used
	// (PlayersUser), which is what locks them on the roster.
	HandRoster bool
	// Divisions reports whether the Game's settings offer the fest's divisions
	// to show or hide: the formats whose results tabs carry the chips.
	Divisions bool
	// OutsideDivisions reports whether a Division can play out of competition in the
	// format: its teams stand below the rest in the whole field, with no place there
	// (ADR-0020). Only OD's page knows how to draw it.
	OutsideDivisions bool
	// DSL is how the format takes a scheme written in the DSL.
	DSL DSLUse
	// DefaultDSL is the scheme the creation form prefills for a fest of so many
	// participants; nil offers an empty editor.
	DefaultDSL func(participants int) string
	// UpgradeDSL, when set, is the scheme a clear writes for a Game of this
	// format that was made before the format had a DSL, from its stored
	// scheme JSON. Clearing such a Game moves it onto the DSL.
	UpgradeDSL func(participants int, schemeJSON string) string
	// LegacyPasted reports whether a Game of this format may be one pasted as
	// detailed JSON before 2026-10-06, when every bracket Game came to need a
	// DSL (ADR-0006, amended). Such a Game has no DSL; a clear rebuilds it from
	// its stored scheme, and nothing recompiles it. No new one is created.
	LegacyPasted bool
	// ToursSeed reports whether a seed by players may rank this format's
	// Game after some of its tours only (`tours:` in `[init]`).
	ToursSeed bool
	// Results is the computed results view the results endpoint answers with;
	// nil answers that the format has none.
	Results func(schemeJSON, stateJSON string) (any, error)
	// ResultsOutside is Results for a format that ranks some Divisions out of
	// competition (OutsideDivisions): outside is those, which its numbers
	// leave out. Nil reckons with Results alone.
	ResultsOutside func(schemeJSON, stateJSON string, outside []string) (any, error)
	// Sheets is the layout of the Game's xlsx export.
	Sheets Sheets
	// Journal is how the host's history page describes the Game's edits.
	Journal Journal
	// Protocol is the in-match ruleset a bout of the format plays: its
	// document, its scoring, and the optional capabilities code elsewhere asks
	// for with As (protocol.go).
	Protocol Protocol
}

// DSLUse is how a format takes a scheme in the DSL. The zero value is
// undeclared, which the registry's tests refuse.
type DSLUse int

const (
	_ DSLUse = iota
	// DSLAccepted: a flat Game may be created from a DSL, and its settings page
	// does not edit it. Its document is one sitting shaped by the creation
	// form's own fields, which a recompile would deal again from scratch.
	DSLAccepted
	// DSLEditable: a Game's settings page edits its DSL and recompiles it.
	DSLEditable
	// DSLRefused: the DSL cannot describe the format, so a Game is never
	// created from one (Multi's shape is its minigames).
	DSLRefused
)

// Sheets names the layout of a format's xlsx export; export/gameexport keeps a
// builder for each. The zero value is undeclared.
type Sheets int

const (
	_ Sheets = iota
	// SheetsODRating is the rating.chgk.info tournament-tours sheet, with the
	// teams' rating ids.
	SheetsODRating
	// SheetsODTables is the same sheet without rating ids: the friendship
	// cup's tables are no rating teams.
	SheetsODTables
	// SheetsKSI is the detailed and results sheets of a KSI document.
	SheetsKSI
	SheetsMulti
	// SheetsEK, SheetsBrain, SheetsTroika and SheetsHamsa are a sheet per
	// stage, a block per bout.
	SheetsEK
	SheetsBrain
	SheetsTroika
	SheetsHamsa
)

// Journal names how the history page reads a format's edits. The zero value
// is undeclared.
type Journal int

const (
	_ Journal = iota
	// JournalEvents lists the coarse events only.
	JournalEvents
	// JournalEKRows reads EK's answer and theme rows, with team and match names.
	JournalEKRows
	// JournalODPatches reads the patches of an OD document (its teams by number).
	JournalODPatches
	// JournalKSIPatches reads the patches of a KSI document.
	JournalKSIPatches
)

// Get returns the Definition of a game type; an unknown or empty type reads as
// the Default format, the way every page route treated it.
func Get(code string) Definition {
	if d, ok := byCode[code]; ok {
		return d
	}
	return byCode[Default]
}

// Lookup returns the Definition of a registered game type.
func Lookup(code string) (Definition, bool) {
	d, ok := byCode[code]
	return d, ok
}

// Known reports whether a code names a registered format — what a creation
// form asks instead of listing the formats it will accept.
func Known(code string) bool {
	_, ok := byCode[code]
	return ok
}

// All is every registered format, in the order the creation form offers them.
func All() []Definition {
	return append([]Definition(nil), registry...)
}

// Codes is the code of every registered format the predicate holds for, in
// registry order: what a query naming a set of formats binds.
func Codes(pred func(Definition) bool) []string {
	var out []string
	for _, d := range registry {
		if pred(d) {
			out = append(out, d.Code)
		}
	}
	return out
}

// EKShaped reports whether a format plays EK's bout (Definition.EKBout). EK
// and Erudit-Sextet differ in one thing only, how many players a team seats on
// a theme, so the generic code that used to name EK alone asks this.
func EKShaped(code string) bool {
	d, ok := byCode[code]
	return ok && d.EKBout
}

// IsIndividual reports whether the format seats players rather than teams.
func IsIndividual(code string) bool {
	d, ok := byCode[code]
	return ok && d.Individual
}

// SeatsTroikas reports whether the format seats troikas rather than teams.
func SeatsTroikas(code string) bool {
	d, ok := byCode[code]
	return ok && d.Troikas
}

// KeepsEntrantList reports whether a Game of the format keeps an entrant list
// the host edits on its entrants tab, and seats the entrants the creation
// form ticks: every registered format that is not flat (ADR-0023).
func KeepsEntrantList(code string) bool {
	d, ok := byCode[code]
	return ok && !d.Flat
}

// registry is the single source of truth for known game types, in the order
// the creation form offers them. Each format's Definition, with its Protocol,
// is in its own <format>_protocol.go (or <format>.go) beside its document.
var registry = []Definition{
	odFormat, mpFormat, ksiFormat, brainFormat, ekFormat, esFormat, siFormat,
	multiFormat, troikaFormat, hamsaFormat, kdFormat,
}

// byCode indexes the registry.
var byCode = func() map[string]Definition {
	out := make(map[string]Definition, len(registry))
	for _, d := range registry {
		if _, dup := out[d.Code]; dup {
			panic("games: duplicate format " + d.Code)
		}
		out[d.Code] = d
	}
	return out
}()

// Label returns the short display label for a game type, falling back to the
// raw code for unknown types (matching the previous gameTypeLabel behaviour).
func Label(code string) string {
	if d, ok := byCode[code]; ok {
		return d.Label
	}
	return code
}

// mustJSON marshals value to a JSON string, returning "{}" on the (impossible
// for these inputs) marshal error. Mirrors the server-side helper of the same
// name so the pure per-game builders below produce identical bytes.
func mustJSON(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		return "{}"
	}
	return string(data)
}

// KSIThemeCount is the fixed number of themes in a KSI (team jeopardy) game.
const KSIThemeCount = 20
