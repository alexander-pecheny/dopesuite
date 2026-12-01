// Package flatgame keeps a flat game — one Block, one Match, the whole document
// on it (ChGK, KSI) — a Structure like every other. A flat document changes
// two ways, SetStateTx and PatchStateTx, and both end the same way: the Match's
// seats follow the document's team list, the Protocol scores the document
// into match_results, and the Block ranks into stage_standings. SettleTx is
// that ending on its own, for a game just built, cleared or migrated.
package flatgame

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"dope/dope/domain/games"
	"dope/dope/domain/multifest"
	"dope/dope/domain/resolver"
	"dope/dope/domain/scoring"
	"dope/dope/platform/util"
	"dope/dope/storage/festwrite"
	"dope/dope/storage/store"
)

// ErrNotFlat is a game whose Protocol keeps no document on one Match.
var ErrNotFlat = errors.New("flatgame: not a flat format")

// SetStateTx replaces the whole document, journalled as one replace op.
func SetStateTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, raw string) error {
	matchID, err := store.FlatMatchID(ctx, tx, gameID)
	if err != nil {
		return err
	}
	if err := festwrite.SetFlatGameStateTx(ctx, tx, matchID, raw); err != nil {
		return err
	}
	return settleTx(ctx, tx, festID, gameID, matchID)
}

// SaveDocumentTx writes a Game's document where it lives (store.GameDoc): on
// its 'main' Match, journalled as the ops that made it (or as one replace when
// ops is nil) and settled; or, for a Game without one, on the game row.
func SaveDocumentTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, matchID sql.NullInt64, next string, ops []store.BlobOp) error {
	if !matchID.Valid {
		result, err := tx.ExecContext(ctx, `
update games set state_json = ?, updated_at = ? where fest_id = ? and id = ?`, next, util.UtcNow(), festID, gameID)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return sql.ErrNoRows
		}
		return nil
	}
	if ops == nil {
		if err := festwrite.SetFlatGameStateTx(ctx, tx, matchID.Int64, next); err != nil {
			return err
		}
		return settleTx(ctx, tx, festID, gameID, matchID.Int64)
	}
	return PatchStateTx(ctx, tx, festID, gameID, matchID.Int64, next, ops)
}

// PatchStateTx stores a document the caller already patched, journalling the
// ops that made it.
func PatchStateTx(ctx context.Context, tx *sql.Tx, festID, gameID, matchID int64, next string, ops []store.BlobOp) error {
	if _, err := tx.ExecContext(ctx, `update matches set state_json = ? where id = ?`, next, matchID); err != nil {
		return err
	}
	if err := festwrite.JournalMatchPatchTx(ctx, tx, matchID, ops); err != nil {
		return err
	}
	return settleTx(ctx, tx, festID, gameID, matchID)
}

// SettleTx seats, scores and ranks a flat game from the document it holds.
func SettleTx(ctx context.Context, tx *sql.Tx, festID, gameID int64) error {
	matchID, err := store.FlatMatchID(ctx, tx, gameID)
	if err != nil {
		return err
	}
	return settleTx(ctx, tx, festID, gameID, matchID)
}

func settleTx(ctx context.Context, tx *sql.Tx, festID, gameID, matchID int64) error {
	if _, err := tx.ExecContext(ctx, `update games set updated_at = ? where id = ?`, util.UtcNow(), gameID); err != nil {
		return err
	}
	var gameType, state string
	if err := tx.QueryRowContext(ctx, `
select g.game_type, m.state_json from matches m join games g on g.id = m.game_id where m.id = ?`, matchID).Scan(&gameType, &state); err != nil {
		return err
	}
	seater, ok := games.As[games.Seater](gameType)
	if !ok {
		return fmt.Errorf("%w: %s", ErrNotFlat, gameType)
	}
	if err := seatTx(ctx, tx, festID, gameID, matchID, seater.Seats(json.RawMessage(state))); err != nil {
		return err
	}
	match, err := store.LoadMatchState(ctx, tx, store.MatchSelector{FestID: festID, GameID: gameID, MatchID: matchID})
	if err != nil {
		return err
	}
	if err := scoring.RecalculateMatchResultsTx(ctx, tx, match); err != nil {
		return err
	}
	_, err = resolver.ResolveGameSlotsTx(ctx, tx, gameID)
	return err
}

// seatTx makes the Match's slots the document's team list: seat i is the
// Participant of the fest team the i-th team is (seatFestNumbers), under the
// fest team's name; a name the document gives the team its own way is kept
// for the Game in game_team_names (gameNamesTx). A team without a number, or
// a guest team, sits in an empty seat. The Game's entrant list follows when
// every seat is numbered, and is dropped otherwise so the numbering guard
// falls back to the fest's registry.
func seatTx(ctx context.Context, tx *sql.Tx, festID, gameID, matchID int64, seats []games.Seat) error {
	multiFestVenueID, err := multifest.GameVenue(ctx, tx, gameID)
	if err != nil {
		return err
	}
	festNumber, err := multifest.FestNumbers(ctx, tx, festID, multiFestVenueID)
	if err != nil {
		return err
	}
	// A participant is the fest's team: it keeps the fest's name, and a game
	// that names the team its own way (ADR-0038) keeps that name for itself.
	festNames, err := festTeamNames(ctx, tx, festID)
	if err != nil {
		return err
	}
	festOf := seatFestNumbers(seats, festNumber, festNames, multiFestVenueID == 0)
	wanted := make([]int64, len(seats))
	numbered := true
	for i, seat := range seats {
		if seat.Number < 0 {
			// A Multi guest team (games.MultiGuest) lives in the document
			// alone: no fest Participant is minted for it, and it does not
			// stop the numbered teams from being the Game's entrant list.
			continue
		}
		number := festOf[i]
		if number == 0 {
			numbered = false
			continue
		}
		own, ok := festNames[number]
		if !ok {
			own = [2]string{seat.Name, seat.City}
		}
		id, err := store.EnsureParticipantByNumber(ctx, tx, festID, "team", number, own[0], own[1])
		if err != nil {
			return err
		}
		wanted[i] = id
	}
	current, err := store.CollectRows(ctx, tx, `
select coalesce(participant_id, 0) from match_slots where match_id = ? order by slot_index`, []any{matchID},
		func(rows *sql.Rows) (int64, error) {
			var id int64
			err := rows.Scan(&id)
			return id, err
		})
	if err != nil {
		return err
	}
	if len(current) == len(wanted) {
		same := true
		for i := range wanted {
			same = same && current[i] == wanted[i]
		}
		if same {
			if same, err = sameNumbersTx(ctx, tx, gameID, seats, wanted); err != nil {
				return err
			}
		}
		if same {
			return gameNamesTx(ctx, tx, gameID, seats, wanted, festNames, festOf)
		}
	}
	for _, q := range []string{
		`delete from match_slots where match_id = ?`,
		`delete from match_results where match_id = ?`,
	} {
		if _, err := tx.ExecContext(ctx, q, matchID); err != nil {
			return err
		}
	}
	for _, q := range []string{
		`delete from game_assignments where game_id = ?`,
		`delete from game_participants where game_id = ?`,
	} {
		if _, err := tx.ExecContext(ctx, q, gameID); err != nil {
			return err
		}
	}
	for i, seat := range seats {
		ref := store.SeedRef(int(seat.Number)).JSON()
		if _, err := tx.ExecContext(ctx, `
insert into match_slots(match_id, slot_index, source_type, source_ref_json, participant_id, locked)
values(?, ?, 'seed', ?, ?, 0)`, matchID, i, ref, util.NullableInt64(wanted[i])); err != nil {
			return err
		}
		if wanted[i] == 0 {
			continue
		}
		if _, err := tx.ExecContext(ctx, `
insert into game_assignments(game_id, basket, number, participant_id) values(?, 1, ?, ?)
on conflict(game_id, basket, number) do update set participant_id = excluded.participant_id`,
			gameID, seat.Number, wanted[i]); err != nil {
			return err
		}
		if numbered {
			if _, err := tx.ExecContext(ctx, `
insert into game_participants(game_id, participant_id, position, number) values(?, ?, ?, ?)
on conflict(game_id, participant_id) do update set position = excluded.position, number = excluded.number`,
				gameID, wanted[i], i+1, seat.Number); err != nil {
				return err
			}
		}
	}
	if _, err := tx.ExecContext(ctx, `update matches set participant_count = ? where id = ?`, len(seats), matchID); err != nil {
		return err
	}
	return gameNamesTx(ctx, tx, gameID, seats, wanted, festNames, festOf)
}

// sameNumbersTx reports whether the Game already numbers each seated
// Participant as the document does: two teams that swap numbers keep their
// seats and change only these.
func sameNumbersTx(ctx context.Context, tx *sql.Tx, gameID int64, seats []games.Seat, wanted []int64) (bool, error) {
	stored, err := store.CollectRows(ctx, tx, `select number, participant_id from game_assignments where game_id = ?`, []any{gameID},
		func(rows *sql.Rows) ([2]int64, error) {
			var pair [2]int64
			return pair, rows.Scan(&pair[0], &pair[1])
		})
	if err != nil {
		return false, err
	}
	want := map[[2]int64]bool{}
	for i, seat := range seats {
		if wanted[i] != 0 {
			want[[2]int64{seat.Number, wanted[i]}] = true
		}
	}
	if len(stored) != len(want) {
		return false, nil
	}
	for _, pair := range stored {
		if !want[pair] {
			return false, nil
		}
	}
	return true, nil
}

// seatFestNumbers is the fest team each seat is, by the fest's number: the
// team under the seat's number when the names agree, else the one fest team
// of the seat's name, else the team under its number, which this Game names
// its own way. A Game whose own list numbers its teams unlike the fest
// (ADR-0038) seats each team as itself, so its results, the seedings drawn
// from it and the rating export follow the team and not the number. 0 is a
// seat with no fest team: a guest, a team without a name, a number the venue
// gives no team, or one whose team another seat already is. A Game on a venue
// (byNames false) seats by number alone: a name could find the team of
// another venue.
func seatFestNumbers(seats []games.Seat, festNumber func(int64) (int64, bool), festNames map[int64][2]string, byNames bool) []int64 {
	byName := map[string]int64{}
	for number, names := range festNames {
		if !byNames {
			break
		}
		key := util.AlphaKey(names[0])
		if _, twice := byName[key]; twice {
			byName[key] = 0
			continue
		}
		byName[key] = number
	}
	under := func(seat games.Seat) int64 {
		if seat.Number < 0 || seat.Name == "" {
			return 0
		}
		number, ok := festNumber(seat.Number)
		if !ok {
			return 0
		}
		return number
	}
	out := make([]int64, len(seats))
	taken := map[int64]bool{}
	take := func(i int, number int64) {
		if number > 0 && out[i] == 0 && !taken[number] && under(seats[i]) > 0 {
			out[i], taken[number] = number, true
		}
	}
	for i, seat := range seats {
		if number := under(seat); util.AlphaKey(festNames[number][0]) == util.AlphaKey(seat.Name) {
			take(i, number)
		}
	}
	for i, seat := range seats {
		take(i, byName[util.AlphaKey(seat.Name)])
	}
	for i, seat := range seats {
		take(i, under(seat))
	}
	return out
}

// festTeamNames is the fest's teams' own names and cities, by number.
func festTeamNames(ctx context.Context, q store.Queryer, festID int64) (map[int64][2]string, error) {
	rows, err := store.CollectRows(ctx, q, `
select number, name, coalesce(city, '') from fest_teams where fest_id = ? and deleted = 0 and number is not null`, []any{festID},
		func(rows *sql.Rows) (struct {
			number int64
			names  [2]string
		}, error) {
			var r struct {
				number int64
				names  [2]string
			}
			return r, rows.Scan(&r.number, &r.names[0], &r.names[1])
		})
	if err != nil {
		return nil, err
	}
	out := make(map[int64][2]string, len(rows))
	for _, r := range rows {
		out[r.number] = r.names
	}
	return out, nil
}

// gameNamesTx keeps for the game the name and city each seat
// has in this game where they are not its fest team's own, and drops the
// names of the Participants it no longer seats.
func gameNamesTx(ctx context.Context, tx *sql.Tx, gameID int64, seats []games.Seat, wanted []int64, festNames map[int64][2]string, festOf []int64) error {
	seated := map[int64]bool{}
	for _, id := range wanted {
		seated[id] = true
	}
	named, err := store.CollectRows(ctx, tx, `select participant_id from game_team_names where game_id = ?`, []any{gameID},
		func(rows *sql.Rows) (int64, error) {
			var id int64
			return id, rows.Scan(&id)
		})
	if err != nil {
		return err
	}
	for _, id := range named {
		if seated[id] {
			continue
		}
		if _, err := tx.ExecContext(ctx, `delete from game_team_names where game_id = ? and participant_id = ?`, gameID, id); err != nil {
			return err
		}
	}
	for i, seat := range seats {
		if wanted[i] == 0 {
			continue
		}
		own, ok := festNames[festOf[i]]
		if !ok {
			continue
		}
		if err := store.SetGameTeamName(ctx, tx, gameID, wanted[i], seat.Name, seat.City, own[0], own[1]); err != nil {
			return err
		}
	}
	return nil
}
