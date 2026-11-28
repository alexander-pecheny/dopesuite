package roster

import "testing"

func numbered(teams []OwnTeam) map[string]int64 {
	out := map[string]int64{}
	for _, team := range teams {
		out[team.Key] = team.Number
	}
	return out
}

func threeTeams() []OwnTeam {
	return []OwnTeam{{Key: "r1", Number: 1, Name: "A"}, {Key: "r2", Number: 2, Name: "B"}, {Key: "r3", Number: 3, Name: "C"}}
}

// Number overrides apply as one renumbering: a cycle needs no spare number
// and the order they were made in does not matter.
func TestNumberOverridesApplyTogether(t *testing.T) {
	overrides := []Override{
		{ID: 1, Kind: OverrideNumber, Team: "r1", Number: 2},
		{ID: 2, Kind: OverrideNumber, Team: "r2", Number: 3},
		{ID: 3, Kind: OverrideNumber, Team: "r3", Number: 1},
	}
	got := numbered(applyOverrides(threeTeams(), overrides))
	if got["r1"] != 2 || got["r2"] != 3 || got["r3"] != 1 {
		t.Fatalf("numbers %v", got)
	}
	for _, o := range overrides {
		if !o.Applied {
			t.Fatalf("override %d not applied", o.ID)
		}
	}
}

// Two teams that would share a number keep theirs; a team without an
// override keeps its number against one that wants it.
func TestNumberOverridesThatCollideStay(t *testing.T) {
	overrides := []Override{{ID: 1, Kind: OverrideNumber, Team: "r1", Number: 3}, {ID: 2, Kind: OverrideNumber, Team: "r2", Number: 5}}
	got := numbered(applyOverrides(threeTeams(), overrides))
	if got["r1"] != 1 || got["r2"] != 5 || got["r3"] != 3 {
		t.Fatalf("numbers %v", got)
	}
	if overrides[0].Applied || !overrides[1].Applied {
		t.Fatalf("applied %v", overrides)
	}
}

// The last number override of a team is the one it plays under.
func TestLastNumberOverrideWins(t *testing.T) {
	overrides := []Override{{ID: 1, Kind: OverrideNumber, Team: "r1", Number: 101}, {ID: 2, Kind: OverrideNumber, Team: "r1", Number: 4}}
	if got := numbered(applyOverrides(threeTeams(), overrides)); got["r1"] != 4 {
		t.Fatalf("numbers %v", got)
	}
}

// A team added under a number another team keeps is not added.
func TestAddedTeamUnderATakenNumber(t *testing.T) {
	overrides := []Override{{ID: 1, Kind: OverrideAddTeam, Team: "a1", Add: &OwnTeam{Name: "D", Number: 2}}}
	teams := applyOverrides(threeTeams(), overrides)
	if len(teams) != 3 || overrides[0].Applied {
		t.Fatalf("teams %v, applied %v", teams, overrides[0].Applied)
	}
	// Once B moves away, it fits.
	overrides = append(overrides, Override{ID: 2, Kind: OverrideNumber, Team: "r2", Number: 7})
	if teams = applyOverrides(threeTeams(), overrides); len(teams) != 4 || !overrides[0].Applied {
		t.Fatalf("teams %v", teams)
	}
}
