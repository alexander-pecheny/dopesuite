package server

import "testing"

func TestBoardSettingsRoundTrip(t *testing.T) {
	c, boardID, _ := boardWithList(t)
	if snap := getSnap(t, c, boardID); snap.Settings != nil {
		t.Fatalf("a new board has settings %v", *snap.Settings)
	}
	const settings = `{"warnOff":["comment"],"authors":true}`
	mustStatus(t, c.do("PATCH", "/api/boards/"+boardID, map[string]string{"settings": enc(settings)}), 204)
	if snap := getSnap(t, c, boardID); snap.Settings == nil || dec(*snap.Settings) != settings || snap.Name != "b" {
		t.Fatalf("settings = %v, name = %q", snap.Settings, snap.Name)
	}
	mustStatus(t, c.do("PATCH", "/api/boards/"+boardID, map[string]string{"settings": ""}), 204)
	if snap := getSnap(t, c, boardID); snap.Settings != nil {
		t.Fatalf("settings after clearing = %v", *snap.Settings)
	}
}
