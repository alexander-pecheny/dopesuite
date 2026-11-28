package roster

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"dope/dope/storage/store"
	dopestrings "dope/i18nstrings"

	corei18n "code.pecheny.me/pecheny/dopesuite/dopecore/i18nstrings"
)

// The writes of a tethered Game's overrides (ADR-0038): add one, take one
// back, and the number typed in the table, which is a number override.

// tetheredGame reads a Game that follows a source, about to change its
// overrides, with the teams the source and its overrides give it now.
func tetheredGame(ctx context.Context, tx *sql.Tx, festID, gameID int64) (changed, error) {
	doc, src, err := changingGame(ctx, tx, festID, gameID)
	if err != nil {
		return changed{}, err
	}
	if src.own {
		return changed{}, corei18n.User(dopestrings.Default.Entrants.Own.HasList())
	}
	// A bout game's first override takes its hand rosters along.
	if BoutTeamGame(doc.GameType) && src.plain() {
		if src, err = handRostersToOverrides(ctx, tx, festID, doc, src); err != nil {
			return changed{}, err
		}
	}
	teams, _, err := resolveTeams(ctx, tx, festID, src, map[int64]bool{})
	return changed{doc: doc, src: src, teams: teams}, err
}

type changed struct {
	doc   store.GameDoc
	src   teamsSource
	teams []OwnTeam
}

// save stores the overrides and refolds the Game and its followers.
func (c changed) save(ctx context.Context, tx *sql.Tx, festID int64) ([]GameStateBroadcast, error) {
	if err := storeSource(ctx, tx, c.src); err != nil {
		return nil, err
	}
	return refoldWithFollowersTx(ctx, tx, festID, c.doc)
}

// AddOverrideTx adds an override to a tethered Game. It refuses one that
// does not apply to the teams as they are, and one that would take away a
// team the Game holds answers for.
func AddOverrideTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, o Override) ([]GameStateBroadcast, error) {
	c, err := tetheredGame(ctx, tx, festID, gameID)
	if err != nil {
		return nil, err
	}
	o.ID = nextOverrideID(c.src.overrides)
	if BoutTeamGame(c.doc.GameType) && !boutOverride(o.Kind) {
		return nil, corei18n.User(dopestrings.Default.Entrants.Own.OverrideFailed())
	}
	if o.Kind == OverrideNumber {
		if err := c.renumber(ctx, tx, festID, map[string]int64{o.Team: o.Number}); err != nil {
			return nil, err
		}
		return c.save(ctx, tx, festID)
	}
	if err := c.prepare(&o); err != nil {
		return nil, err
	}
	if o.Kind == OverrideAddTeam && numberTaken(c.teams, o.Add.Number, -1) {
		return nil, corei18n.User(dopestrings.Default.Entrants.Own.NumberTaken(fmt.Sprint(o.Add.Number), numberOwner(c.teams, o.Add.Number), o.Add.Name))
	}
	if _, ok := applyOverride(append([]OwnTeam(nil), c.teams...), o); !ok {
		return nil, corei18n.User(dopestrings.Default.Entrants.Own.OverrideFailed())
	}
	c.src.overrides = append(c.src.overrides, o)
	return c.save(ctx, tx, festID)
}

// boutOverride says a bout game takes this kind of override: who a team is,
// never who sits where (its entrant list says that).
func boutOverride(kind string) bool {
	switch kind {
	case OverrideRename, OverrideCity, OverrideAddPlayer, OverrideRemovePlayer, OverrideMovePlayer:
		return true
	}
	return false
}

func nextOverrideID(overrides []Override) int64 {
	var top int64
	for _, o := range overrides {
		top = max(top, o.ID)
	}
	return top + 1
}

// prepare tidies an override and gives it its labels: the team names it
// shows when its team is gone.
func (c changed) prepare(o *Override) error {
	o.Name, o.City = strings.TrimSpace(o.Name), strings.TrimSpace(o.City)
	if o.Kind == OverrideAddTeam {
		return c.prepareAdd(o)
	}
	at := teamAt(c.teams, o.Team)
	if at < 0 {
		return corei18n.User(dopestrings.Default.Entrants.Own.OverrideFailed())
	}
	o.Label = c.teams[at].Name
	if to := teamAt(c.teams, o.To); to >= 0 {
		o.ToLabel = c.teams[to].Name
	}
	switch o.Kind {
	case OverrideRename:
		if o.Name == "" {
			return corei18n.User(dopestrings.Default.Entrants.Own.NameMissing("1"))
		}
	case OverrideFlags:
		o.Flags = FlagShortNames(ParseFlags(strings.Join(o.Flags, ",")))
	case OverrideRemoveTeam:
		for _, seat := range enteredSeats(c.doc) {
			if seat.Number == c.teams[at].Number {
				return corei18n.User(dopestrings.Default.Entrants.Own.Entered(seat.Name))
			}
		}
	}
	return nil
}

// prepareAdd gives an added team its key and, without one, the next number.
func (c changed) prepareAdd(o *Override) error {
	if o.Add == nil || strings.TrimSpace(o.Add.Name) == "" {
		return corei18n.User(dopestrings.Default.Entrants.Own.NameMissing("1"))
	}
	add := o.Add.stored()
	add.Name, add.City = strings.TrimSpace(add.Name), strings.TrimSpace(add.City)
	if add.Number <= 0 {
		add.Number = topNumber(c.teams) + 1
	}
	o.Add, o.Team, o.Label = &add, fmt.Sprintf("a%d", o.ID), add.Name
	return nil
}

// DeleteOverrideTx takes an override back.
func DeleteOverrideTx(ctx context.Context, tx *sql.Tx, festID, gameID, overrideID int64) ([]GameStateBroadcast, error) {
	c, err := tetheredGame(ctx, tx, festID, gameID)
	if err != nil {
		return nil, err
	}
	kept := c.src.overrides[:0:0]
	for _, o := range c.src.overrides {
		if o.ID != overrideID {
			kept = append(kept, o)
		}
	}
	// A team that leaves with its override but has answers stays for them
	// (planSeats).
	c.src.overrides = kept
	return c.save(ctx, tx, festID)
}

// SetTeamNumbersTx renumbers a tethered Game's teams at once: numbers maps a
// team's key to its number, and a team it leaves out keeps the one it has.
// The numbers are checked together, so teams may swap. Each team whose
// number differs from the source's keeps one number override.
func SetTeamNumbersTx(ctx context.Context, tx *sql.Tx, festID, gameID int64, numbers map[string]int64) ([]GameStateBroadcast, error) {
	c, err := tetheredGame(ctx, tx, festID, gameID)
	if err != nil {
		return nil, err
	}
	if BoutTeamGame(c.doc.GameType) {
		return nil, corei18n.User(dopestrings.Default.Entrants.Own.OverrideFailed())
	}
	if err := c.renumber(ctx, tx, festID, numbers); err != nil {
		return nil, err
	}
	return c.save(ctx, tx, festID)
}

// renumber replaces the Game's number overrides with the ones that give its
// teams these numbers.
func (c *changed) renumber(ctx context.Context, tx *sql.Tx, festID int64, numbers map[string]int64) error {
	final := make([]OwnTeam, len(c.teams))
	copy(final, c.teams)
	for key, number := range numbers {
		at := teamAt(final, key)
		if at < 0 {
			return corei18n.User(dopestrings.Default.Entrants.Own.OverrideFailed())
		}
		final[at].Number = number
	}
	owner := map[int64]string{}
	for _, team := range final {
		if team.Number <= 0 {
			return corei18n.User(dopestrings.Default.Entrants.Own.NumberMissing(team.Name))
		}
		if other, taken := owner[team.Number]; taken {
			return corei18n.User(dopestrings.Default.Entrants.Own.NumberTaken(fmt.Sprint(team.Number), other, team.Name))
		}
		owner[team.Number] = team.Name
	}
	kept := c.src.overrides[:0:0]
	for _, o := range c.src.overrides {
		if o.Kind != OverrideNumber {
			kept = append(kept, o)
		}
	}
	base := c.src
	base.overrides = kept
	before, _, err := resolveTeams(ctx, tx, festID, base, map[int64]bool{})
	if err != nil {
		return err
	}
	for _, team := range final {
		if at := teamAt(before, team.Key); at >= 0 && before[at].Number == team.Number {
			continue
		}
		kept = append(kept, Override{ID: nextOverrideID(kept), Kind: OverrideNumber, Team: team.Key, Label: team.Name, Number: team.Number})
	}
	c.src.overrides = kept
	return nil
}

func numberOwner(teams []OwnTeam, number int64) string {
	for _, team := range teams {
		if team.Number == number {
			return team.Name
		}
	}
	return ""
}
