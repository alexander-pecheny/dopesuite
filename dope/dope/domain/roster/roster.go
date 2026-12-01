// Package roster holds the fest roster/seed data layer: the imported-team shape,
// the pure transforms that fold a roster into a game's OD/KSI scheme+state, and
// the per-game tx helpers that propagate a roster change and report the affected
// game states. Depends only on the games/store/util leaves (no server coupling),
// so the server and the host-page handlers share one definition.
package roster

import (
	"context"
	"database/sql"
	"dope/dope/domain/contested"
	"dope/dope/domain/core"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"dope/dope/domain/flatgame"
	"dope/dope/domain/games"
	"dope/dope/domain/multifest"
	"dope/dope/platform/util"
	"dope/dope/storage/store"
)

// MaxSquad is the most players a team's roster may hold.
const MaxSquad = 9

type FestRosterImportTeam struct {
	// LocalID is the fest_teams row this entry is, when it already has one: a
	// team made by hand has no rating id, so the writer finds it by this.
	LocalID  int64
	RatingID int64
	Name     string
	City     string
	// TownID and Country are the rating site's own town and the ISO-3166 code of
	// the country it puts that town in, resolved at import. Country is what the
	// screen draws a flag from; it is empty for a team typed by hand, and for one
	// from a town the site leaves without a country.
	TownID  int64
	Country string
	Number  int64
	Players []FestRosterImportPlayer
	// Flags are the team's Divisions, in the order the source listed them
	// (ADR-0020). Every distinct short name among a fest's teams offers a
	// Division to look at; the app keeps them all and curates none.
	Flags []FestRosterFlag
	// Venue is where the rating site has the team play a synchronous
	// tournament, which puts it on that venue in a synch fest (ADR-0031).
	Venue multifest.RatingVenue
	// OnVenue and VenueNumber are the fest venue a Game of the whole fest
	// finds the team on and its number there (OnVenue fills them).
	OnVenue     int64
	VenueNumber int64
}

// FestRosterFlag is one Flag a team carries: the rating site's id when it came
// from there (0 for a hand-typed one), the short name every page shows and
// links on, and the full name the source spells out.
type FestRosterFlag struct {
	RatingID int64
	Short    string
	Full     string
}

// ParseFlags reads Flags as a host types them, apart by commas.
func ParseFlags(typed string) []FestRosterFlag {
	var flags []FestRosterFlag
	for _, part := range strings.Split(typed, ",") {
		flags = append(flags, FestRosterFlag{Short: part, Full: part})
	}
	return NormalizeFlags(flags)
}

// FlagShortNames is a team's Flags as the documents and the pages carry them:
// the short names alone, in position order.
func FlagShortNames(flags []FestRosterFlag) []string {
	if len(flags) == 0 {
		return nil
	}
	out := make([]string, 0, len(flags))
	for _, flag := range flags {
		out = append(out, flag.Short)
	}
	return out
}

type GameStateBroadcast struct {
	GameID    int64
	GameType  string
	StateJSON []byte
}

// States is the documents updates carry, as a write broadcasts them. A bout
// game's update carries none: its pages read its views again.
func States(updates []GameStateBroadcast) []core.GameState {
	out := make([]core.GameState, 0, len(updates))
	for _, update := range updates {
		if len(update.StateJSON) > 0 {
			out = append(out, core.GameState{GameID: update.GameID, StateJSON: update.StateJSON})
		}
	}
	return out
}

func SortedFestRosterImportTeams(teams []FestRosterImportTeam) []FestRosterImportTeam {
	out := make([]FestRosterImportTeam, len(teams))
	for i, team := range teams {
		out[i] = team
		out[i].Players = append([]FestRosterImportPlayer(nil), team.Players...)
		out[i].Flags = append([]FestRosterFlag(nil), team.Flags...)
		sort.SliceStable(out[i].Players, func(a, b int) bool {
			return util.CompareAlpha(importPlayerName(out[i].Players[a]), importPlayerName(out[i].Players[b])) < 0
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if cmp := util.CompareAlpha(out[i].Name, out[j].Name); cmp != 0 {
			return cmp < 0
		}
		if cmp := util.CompareAlpha(out[i].City, out[j].City); cmp != 0 {
			return cmp < 0
		}
		return out[i].RatingID < out[j].RatingID
	})
	return out
}

// Remap is a renumbering of one venue's teams (an old Number to its new one), or of the
// fest's for Venue 0.
type Remap struct {
	Venue   int64
	Numbers map[int]int
}

// PropagateRosterTx folds the fest roster into every Game whose Protocol
// carries it (games.RosterFolder) — OD's teams and entries, KSI's
// participants and answer rows — and reports the documents it rewrote.
// remap renumbers the cells keyed on a Number in the Games on its venue; zero
// on a plain re-import.
func PropagateRosterTx(ctx context.Context, tx *sql.Tx, festID int64, teams []FestRosterImportTeam, remap Remap) ([]GameStateBroadcast, error) {
	docs, err := store.LoadGameDocs(ctx, tx, festID)
	if err != nil {
		return nil, err
	}
	placement, err := multifest.LoadPlacement(ctx, tx, festID)
	if err != nil {
		return nil, err
	}
	var updates []GameStateBroadcast
	for _, doc := range docs {
		if _, ok := games.As[games.RosterFolder](doc.GameType); !ok {
			continue
		}
		// A Game with a source of its own or overrides is worked out below,
		// after the plain Games, in the order its sources change.
		src, err := loadSource(ctx, tx, doc.GameID)
		if err != nil {
			return nil, err
		}
		if !src.plain() {
			continue
		}
		gameRemap, fold, err := answeredRemap(ctx, tx, doc, remap)
		if err != nil {
			return nil, err
		}
		if !fold {
			continue
		}
		update, err := foldGameTx(ctx, tx, festID, doc, RosterTeams(OnVenue(teams, placement, doc.MultiFestVenueID)), gameRemap)
		if err != nil {
			return nil, err
		}
		updates = append(updates, update)
	}
	more, err := refoldFollowersTx(ctx, tx, festID, 0, true)
	return append(updates, more...), err
}

// answeredRemap is the renumbering a plain Game takes: when it touches the
// Game's results, as the host answered (results.go), none for results that
// stay with their numbers, and no fold at all while the answer is missing.
func answeredRemap(ctx context.Context, tx *sql.Tx, doc store.GameDoc, remap Remap) (Remap, bool, error) {
	if doc.MultiFestVenueID != remap.Venue || !touches(remap.Numbers, doc) {
		return remap, true, nil
	}
	mode, err := askResults(ctx, tx, doc.GameID)
	switch {
	case err != nil || mode == ResultsAsk:
		return remap, false, err
	case mode == ResultsNumbers:
		return Remap{}, true, nil
	}
	return remap, true, nil
}

// foldGameTx folds teams into one flat Game's document (its Protocol a
// games.RosterFolder) and writes it:
// remap renumbers the cells keyed on a Number when the Game is on its venue.
func foldGameTx(ctx context.Context, tx *sql.Tx, festID int64, doc store.GameDoc, teams []games.RosterTeam, remap Remap) (GameStateBroadcast, error) {
	folder, ok := games.As[games.RosterFolder](doc.GameType)
	if !ok {
		return GameStateBroadcast{}, fmt.Errorf("game %d folds no roster", doc.GameID)
	}
	var entryRemap map[int]int
	if doc.MultiFestVenueID == remap.Venue {
		entryRemap = remap.Numbers
	}
	schemeJSON, stateJSON, err := folder.FoldRoster(doc.SchemeJSON, doc.State, teams, entryRemap)
	if err != nil {
		return GameStateBroadcast{}, fmt.Errorf("game %d: %w", doc.GameID, err)
	}
	// A Game of the whole fest keeps a renumbered venue's sheet in step.
	if sheets, ok := games.As[games.VenueSheets](doc.GameType); ok && doc.MultiFestVenueID == 0 && remap.Venue > 0 {
		if stateJSON, err = sheets.RemapVenueSheet(stateJSON, remap.Venue, remap.Numbers); err != nil {
			return GameStateBroadcast{}, fmt.Errorf("game %d: %w", doc.GameID, err)
		}
	}
	if _, err := tx.ExecContext(ctx, `
update games set scheme_json = ?, updated_at = ?
where id = ? and fest_id = ?`, string(schemeJSON), util.UtcNow(), doc.GameID, festID); err != nil {
		return GameStateBroadcast{}, err
	}
	if err := flatgame.SetStateTx(ctx, tx, festID, doc.GameID, string(stateJSON)); err != nil {
		return GameStateBroadcast{}, err
	}
	// A renumbered team's contested answers follow it.
	if refreshed, err := contested.RefreshTx(ctx, tx, festID, doc.GameID); err != nil {
		return GameStateBroadcast{}, err
	} else if refreshed != nil {
		stateJSON = refreshed
	}
	return GameStateBroadcast{GameID: doc.GameID, GameType: doc.GameType, StateJSON: stateJSON}, nil
}

// ScoredNumbers reports which team numbers already carry something a host
// entered, and in which of the fest's games: number to the titles of those
// games, in the order the fest lists them.
//
// It looks only at the flat documents PropagateRosterTx rewrites, because those
// are the ones a roster change can empty: a flat Game seats the whole fest
// roster under the fest's numbers, so a team that leaves the roster takes its
// row with it. A Game that seats its entrants itself (EK, brain, troika) keeps
// them through a re-import and is not asked.
func ScoredNumbers(ctx context.Context, q store.Queryer, festID int64) (map[int64][]string, error) {
	docs, err := store.LoadGameDocs(ctx, q, festID)
	if err != nil {
		return nil, err
	}
	titles, err := gameTitles(ctx, q, festID)
	if err != nil {
		return nil, err
	}
	scored := make(map[int64][]string)
	for _, doc := range docs {
		counter, ok := games.As[games.Entered](doc.GameType)
		if !ok {
			continue
		}
		festNumber, err := multifest.FestNumbers(ctx, q, festID, doc.MultiFestVenueID)
		if err != nil {
			return nil, err
		}
		state := json.RawMessage(doc.State)
		entered, seats := counter.EnteredSeats(state), counter.Seats(state)
		for i, seat := range seats {
			if number, ok := festNumber(seat.Number); ok && i < len(entered) && entered[i] {
				scored[number] = append(scored[number], titles[doc.GameID])
			}
		}
	}
	return scored, nil
}

func gameTitles(ctx context.Context, q store.Queryer, festID int64) (map[int64]string, error) {
	rows, err := q.QueryContext(ctx, `select id, title from games where fest_id = ?`, festID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	titles := make(map[int64]string)
	for rows.Next() {
		var id int64
		var title string
		if err := rows.Scan(&id, &title); err != nil {
			return nil, err
		}
		titles[id] = title
	}
	return titles, rows.Err()
}

// OnVenue is the part of the roster a Game on this venue seats, under the
// venue's own numbers: all of it, under the fest's, for a Game on none.
func OnVenue(teams []FestRosterImportTeam, placement multifest.Placement, multiFestVenueID int64) []FestRosterImportTeam {
	if multiFestVenueID == 0 {
		// A Game of the whole fest keeps each team's venue and number there.
		out := make([]FestRosterImportTeam, len(teams))
		for i, team := range teams {
			place := placement.Of(team.LocalID, team.RatingID, team.Number)
			team.OnVenue, team.VenueNumber = place.Venue, place.Number
			out[i] = team
		}
		return out
	}
	out := make([]FestRosterImportTeam, 0, len(teams))
	for _, team := range teams {
		if place := placement.Of(team.LocalID, team.RatingID, team.Number); place.Venue == multiFestVenueID {
			team.Number = place.Number
			out = append(out, team)
		}
	}
	return out
}

// RosterTeams is the roster as a flat Protocol folds it.
func RosterTeams(teams []FestRosterImportTeam) []games.RosterTeam {
	out := make([]games.RosterTeam, 0, len(teams))
	for _, team := range teams {
		out = append(out, games.RosterTeam{
			Name:   team.Name,
			City:   team.City,
			Number: team.Number,
			Flags:  FlagShortNames(team.Flags),
			Venue:  team.OnVenue, VenueNumber: team.VenueNumber,
		})
	}
	return out
}

// FestRosterPlayerView is one player in a team's roster line. RatingID (when
// present) links to the player's rating.chgk.info page in the roster view.
type FestRosterPlayerView struct {
	Name     string `json:"name"`
	RatingID int64  `json:"ratingID,omitempty"`
}

// FestRosterTeamView is one team with its ordered players, for the read-only
// "roster" view shown to every visitor of a fest. Sourced from the
// canonical fest roster tables (fest_teams/fest_players/fest_team_players) so all
// game types (EK/OD/KSI) surface the same "who plays for what team" list. The
// team's and each player's RatingID (when present) link to their respective
// rating.chgk.info pages.
type FestRosterTeamView struct {
	Number   int64                  `json:"number,omitempty"`
	Name     string                 `json:"name"`
	City     string                 `json:"city,omitempty"`
	RatingID int64                  `json:"ratingID,omitempty"`
	Players  []FestRosterPlayerView `json:"players"`
	// Flags are the team's Divisions by short name (ADR-0020).
	Flags []string `json:"flags,omitempty"`
}

// LoadFestRosterView loads every active team of a fest, or of one venue under
// the venue's numbers, with its ordered players, for the public roster view.
// Teams keep their roster position order; players keep their roster_order
// within each team.
func LoadFestRosterView(ctx context.Context, q store.Queryer, festID, multiFestVenueID int64) ([]FestRosterTeamView, error) {
	rows, err := q.QueryContext(ctx, `
select tt.id, coalesce(case when ? > 0 then tt.venue_number else tt.number end, 0), tt.name, tt.city, coalesce(tt.rating_id, 0),
       coalesce(p.first_name, ''), coalesce(p.last_name, ''), coalesce(p.rating_id, 0)
from fest_teams tt
left join fest_team_players ttp on ttp.team_id = tt.id
left join fest_players p on p.id = ttp.player_id
where tt.fest_id = ? and tt.deleted = 0 and (? = 0 or tt.multifest_venue_id = ?)
order by tt.position, tt.id, ttp.roster_order, p.id`, multiFestVenueID, festID, multiFestVenueID, multiFestVenueID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var teams []FestRosterTeamView
	var teamIDs []int64
	byID := make(map[int64]int)
	for rows.Next() {
		var teamID, number, teamRatingID, playerRatingID int64
		var name, city, firstName, lastName string
		if err := rows.Scan(&teamID, &number, &name, &city, &teamRatingID, &firstName, &lastName, &playerRatingID); err != nil {
			return nil, err
		}
		idx, ok := byID[teamID]
		if !ok {
			teams = append(teams, FestRosterTeamView{Number: number, Name: name, City: city, RatingID: teamRatingID})
			idx = len(teams) - 1
			byID[teamID] = idx
			teamIDs = append(teamIDs, teamID)
		}
		if player := store.JoinPlayerName(firstName, lastName); player != "" {
			teams[idx].Players = append(teams[idx].Players, FestRosterPlayerView{Name: player, RatingID: playerRatingID})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	flags, err := LoadFestTeamFlags(ctx, q, festID)
	if err != nil {
		return nil, err
	}
	for i, teamID := range teamIDs {
		teams[i].Flags = FlagShortNames(flags[teamID])
	}
	return teams, nil
}

// LoadFestTeamFlags reads every active team's Flags in position order, by
// fest_team id. One query for the whole fest: a page that lists teams wants
// them all, and a per-team query would be one more round trip each.
func LoadFestTeamFlags(ctx context.Context, q store.Queryer, festID int64) (map[int64][]FestRosterFlag, error) {
	rows, err := q.QueryContext(ctx, `
select f.team_id, coalesce(f.rating_flag_id, 0), f.short, f.full
from fest_team_flags f
join fest_teams tt on tt.id = f.team_id
where tt.fest_id = ? and tt.deleted = 0
order by f.team_id, f.position, f.id`, festID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[int64][]FestRosterFlag)
	for rows.Next() {
		var teamID int64
		var flag FestRosterFlag
		if err := rows.Scan(&teamID, &flag.RatingID, &flag.Short, &flag.Full); err != nil {
			return nil, err
		}
		out[teamID] = append(out[teamID], flag)
	}
	return out, rows.Err()
}

// SetHandFlagsTx writes the Flags a host typed for a team and marks them as
// the host's, so a rating import leaves them alone (ADR-0024).
func SetHandFlagsTx(ctx context.Context, tx *sql.Tx, festID, teamID int64, flags []FestRosterFlag) error {
	if err := ReplaceTeamFlagsTx(ctx, tx, teamID, flags); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `update fest_teams set hand_flags = 1 where id = ? and fest_id = ?`, teamID, festID)
	return err
}

// ReplaceTeamFlagsTx rewrites one team's Flags. An import replaces a team's
// Flags wholesale, and so does a hand edit, so this is the only writer: the old
// rows go, the new ones are inserted in the order given.
func ReplaceTeamFlagsTx(ctx context.Context, tx *sql.Tx, teamID int64, flags []FestRosterFlag) error {
	if _, err := tx.ExecContext(ctx, `delete from fest_team_flags where team_id = ?`, teamID); err != nil {
		return err
	}
	for position, flag := range flags {
		if _, err := tx.ExecContext(ctx, `
insert into fest_team_flags(team_id, position, rating_flag_id, short, full) values(?, ?, ?, ?, ?)`,
			teamID, position, util.NullableInt64(flag.RatingID), flag.Short, flag.Full); err != nil {
			return err
		}
	}
	return nil
}

// NormalizeFlags drops the blank ones, trims both names, fills a missing full
// name from the short one (a hand-typed Flag is only ever short), and keeps the
// first of any two that share a short name — the table's unique key.
func NormalizeFlags(flags []FestRosterFlag) []FestRosterFlag {
	var out []FestRosterFlag
	seen := make(map[string]struct{}, len(flags))
	for _, flag := range flags {
		short := strings.TrimSpace(flag.Short)
		full := strings.TrimSpace(flag.Full)
		if short == "" {
			short = full
		}
		if short == "" {
			continue
		}
		if full == "" {
			full = short
		}
		if _, dup := seen[short]; dup {
			continue
		}
		seen[short] = struct{}{}
		out = append(out, FestRosterFlag{RatingID: flag.RatingID, Short: short, Full: full})
	}
	return out
}

func LoadFestRosterImportTeamsTx(ctx context.Context, q store.Queryer, festID int64) ([]FestRosterImportTeam, error) {
	type loaded struct {
		id   int64
		team FestRosterImportTeam
	}
	rows, err := store.CollectRows(ctx, q, `
select id, coalesce(rating_id, 0), name, city, coalesce(country, ''), coalesce(number, 0)
from fest_teams
where fest_id = ? and deleted = 0
order by position, id`, []any{festID}, func(rows *sql.Rows) (loaded, error) {
		var row loaded
		if err := rows.Scan(&row.id, &row.team.RatingID, &row.team.Name, &row.team.City, &row.team.Country, &row.team.Number); err != nil {
			return row, err
		}
		row.team.LocalID = row.id
		return row, nil
	})
	if err != nil {
		return nil, err
	}
	flags, err := LoadFestTeamFlags(ctx, q, festID)
	if err != nil {
		return nil, err
	}
	teams := make([]FestRosterImportTeam, 0, len(rows))
	for _, row := range rows {
		row.team.Flags = flags[row.id]
		teams = append(teams, row.team)
	}
	return SortedFestRosterImportTeams(teams), nil
}

type FestRosterImportPlayer struct {
	RatingID  int64
	FirstName string
	LastName  string
}

func importPlayerName(player FestRosterImportPlayer) string {
	return store.JoinPlayerName(player.FirstName, player.LastName)
}
