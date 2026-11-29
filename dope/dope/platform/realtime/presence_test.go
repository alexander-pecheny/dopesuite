package realtime

import (
	"encoding/json"
	"slices"
	"testing"
	"time"
)

// presenceOf waits for the next presence event on ch and returns its hosts
// as userID:cursor, skipping anything else the stream carries.
func presenceOf(t *testing.T, ch chan Event) []string {
	t.Helper()
	deadline := time.After(5 * PresenceWindow)
	for {
		select {
		case ev := <-ch:
			if ev.Name != "presence" {
				continue
			}
			var got struct {
				Hosts []PresenceHost `json:"hosts"`
			}
			if err := json.Unmarshal(ev.Data, &got); err != nil {
				t.Fatalf("presence payload %s: %v", ev.Data, err)
			}
			out := []string{}
			for _, h := range got.Hosts {
				out = append(out, h.Username+":"+string(h.Cursor))
			}
			return out
		case <-deadline:
			t.Fatal("no presence event")
			return nil
		}
	}
}

func noPresence(t *testing.T, ch chan Event) {
	t.Helper()
	time.Sleep(2 * PresenceWindow)
	for {
		select {
		case ev := <-ch:
			if ev.Name == "presence" {
				t.Fatalf("unexpected presence event %s", ev.Data)
			}
		default:
			return
		}
	}
}

func TestPresenceRidesTheGamesEditorStreams(t *testing.T) {
	m := NewManager()
	host1, host2 := make(chan Event, 16), make(chan Event, 16)
	viewer, otherGame := make(chan Event, 16), make(chan Event, 16)
	m.AddSubscriber(1, host1, true, 10)
	m.AddSubscriber(1, host2, true, 10)
	m.AddSubscriber(1, viewer, false, 10)
	m.AddSubscriber(1, otherGame, true, 11)
	m.JoinPresence(1, 10, 101)
	m.JoinPresence(1, 10, 102)
	m.JoinPresence(1, 11, 103)
	for _, ch := range []chan Event{host1, host2} {
		if got := presenceOf(t, ch); len(got) != 0 {
			t.Fatalf("nobody has a cursor yet: %v", got)
		}
	}
	presenceOf(t, otherGame)

	// A burst of moves inside one window goes out as one event with the last.
	for i := range 5 {
		m.SetPresence(1, 10, PresenceHost{UserID: 101, Username: "a", Cursor: json.RawMessage(`{"row":` + string(rune('0'+i)) + `}`)})
	}
	m.SetPresence(1, 10, PresenceHost{UserID: 102, Username: "b", Cursor: json.RawMessage(`{"row":9}`)})
	want := []string{`a:{"row":4}`, `b:{"row":9}`}
	for _, ch := range []chan Event{host1, host2} {
		if got := presenceOf(t, ch); !slices.Equal(got, want) {
			t.Fatalf("hosts = %v, want %v", got, want)
		}
		noPresence(t, ch)
	}
	// Neither a viewer nor a host on another game hears it.
	noPresence(t, viewer)
	noPresence(t, otherGame)

	// A hidden page keeps its stream but shows no cursor.
	m.SetPresence(1, 10, PresenceHost{UserID: 102, Username: "b"})
	if got := presenceOf(t, host1); !slices.Equal(got, []string{`a:{"row":4}`}) {
		t.Fatalf("after b hid: %v", got)
	}
	presenceOf(t, host2)

	// A host with two tabs stays until the last one closes.
	m.JoinPresence(1, 10, 101)
	presenceOf(t, host1)
	presenceOf(t, host2)
	m.LeavePresence(1, 10, 101)
	if got := presenceOf(t, host2); !slices.Equal(got, []string{`a:{"row":4}`}) {
		t.Fatalf("a still has a tab open: %v", got)
	}
	presenceOf(t, host1)
	m.LeavePresence(1, 10, 101)
	if got := presenceOf(t, host2); len(got) != 0 {
		t.Fatalf("a closed the last tab: %v", got)
	}
}

func TestPresenceWithoutAStreamIsNotSent(t *testing.T) {
	m := NewManager()
	host := make(chan Event, 16)
	m.AddSubscriber(1, host, true, 10)
	// A move that comes in before its stream is kept, not sent...
	m.SetPresence(1, 10, PresenceHost{UserID: 101, Username: "a", Cursor: json.RawMessage(`{"row":1}`)})
	noPresence(t, host)
	// ...and the stream that opens adopts it.
	m.JoinPresence(1, 10, 101)
	if got := presenceOf(t, host); !slices.Equal(got, []string{`a:{"row":1}`}) {
		t.Fatalf("hosts = %v", got)
	}
}
