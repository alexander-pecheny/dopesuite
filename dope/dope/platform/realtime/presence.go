package realtime

import (
	"cmp"
	"encoding/json"
	"log"
	"slices"
	"sync"
	"time"
)

// Host presence: the other hosts' cursors on a game's sheet. It rides the
// game's own /events stream rather than a stream of its own, and it is batched
// the way edits are (editBatchWindow, deltaCoalesceWindow): a cursor move only
// records where the host is, and once per PresenceWindow the game's hosts are
// sent where everybody is, as one "presence" event.
//
// A host is present while one of their editor streams on the game is open, so
// nothing has to say "still here": when the last stream closes (the client went
// away, or the keepalive write failed), the host drops out of the next batch.
// Each event is the game's whole set, never a change to it, so a subscriber
// that misses one (drop-oldest) is right again with the next.

// PresenceWindow is how long cursor moves on one game gather before the
// game's hosts hear them.
const PresenceWindow = 150 * time.Millisecond

// presenceOrphanTTL is how long the server keeps the cursor of a host with no
// stream open on the game: a move that came in before the stream did. It is
// never sent; the stream that opens adopts it.
const presenceOrphanTTL = 30 * time.Second

// PresenceHost is one host's cursor as the other hosts see it. A nil Cursor
// is a host whose page is open but not on the sheet (a hidden tab).
type PresenceHost struct {
	UserID   int64           `json:"userID"`
	Username string          `json:"username"`
	Color    string          `json:"color"`
	Cursor   json.RawMessage `json:"cursor,omitempty"`
}

type presenceKey struct{ fest, game int64 }

type presenceEntry struct {
	streams int
	host    PresenceHost
	touched time.Time
}

type presenceGame struct {
	users map[int64]*presenceEntry
	timer *time.Timer
}

// presenceHub holds every game's hosts. Its lock is its own: a cursor move
// never waits on the subscriber registry or the write lock.
type presenceHub struct {
	mu    sync.Mutex
	games map[presenceKey]*presenceGame
}

// JoinPresence counts an editor stream of userID on a game, and sends the
// game's hosts their set at the end of the window, so a host who opens the
// page sees everybody at once.
func (m *Manager) JoinPresence(festID, gameID, userID int64) {
	m.presence.mu.Lock()
	defer m.presence.mu.Unlock()
	entry := m.presenceEntryLocked(festID, gameID, userID)
	entry.streams++
	m.schedulePresenceLocked(festID, gameID)
}

// LeavePresence uncounts an editor stream; the host leaves with their last.
func (m *Manager) LeavePresence(festID, gameID, userID int64) {
	m.presence.mu.Lock()
	defer m.presence.mu.Unlock()
	g := m.presence.games[presenceKey{festID, gameID}]
	if g == nil || g.users[userID] == nil {
		return
	}
	entry := g.users[userID]
	entry.streams--
	if entry.streams <= 0 {
		delete(g.users, userID)
	}
	m.schedulePresenceLocked(festID, gameID)
}

// SetPresence records where a host is on a game: their cursor, or nil when
// their page is hidden. The other hosts hear it at the end of the window.
func (m *Manager) SetPresence(festID, gameID int64, host PresenceHost) {
	m.presence.mu.Lock()
	defer m.presence.mu.Unlock()
	entry := m.presenceEntryLocked(festID, gameID, host.UserID)
	entry.host = host
	entry.touched = time.Now()
	if entry.streams > 0 {
		m.schedulePresenceLocked(festID, gameID)
	}
}

func (m *Manager) presenceEntryLocked(festID, gameID, userID int64) *presenceEntry {
	if m.presence.games == nil {
		m.presence.games = make(map[presenceKey]*presenceGame)
	}
	key := presenceKey{festID, gameID}
	g := m.presence.games[key]
	if g == nil {
		g = &presenceGame{users: make(map[int64]*presenceEntry)}
		m.presence.games[key] = g
	}
	entry := g.users[userID]
	if entry == nil {
		entry = &presenceEntry{host: PresenceHost{UserID: userID}, touched: time.Now()}
		g.users[userID] = entry
	}
	return entry
}

// schedulePresenceLocked starts the game's window unless one is running; every
// change inside it goes out with the one flush at its end.
func (m *Manager) schedulePresenceLocked(festID, gameID int64) {
	g := m.presence.games[presenceKey{festID, gameID}]
	if g == nil || g.timer != nil {
		return
	}
	g.timer = time.AfterFunc(PresenceWindow, func() { m.flushPresence(festID, gameID) })
}

// presenceSnapshot is a game's hosts, sorted by user, and drops what nobody
// will claim: an orphan cursor past its TTL, and the game once it is empty.
func (m *Manager) presenceSnapshot(festID, gameID int64) []PresenceHost {
	m.presence.mu.Lock()
	defer m.presence.mu.Unlock()
	key := presenceKey{festID, gameID}
	g := m.presence.games[key]
	if g == nil {
		return []PresenceHost{}
	}
	g.timer = nil
	hosts := []PresenceHost{}
	now := time.Now()
	for userID, entry := range g.users {
		if entry.streams <= 0 {
			if now.Sub(entry.touched) > presenceOrphanTTL {
				delete(g.users, userID)
			}
			continue
		}
		if entry.host.Cursor != nil {
			hosts = append(hosts, entry.host)
		}
	}
	if len(g.users) == 0 {
		delete(m.presence.games, key)
	}
	slices.SortFunc(hosts, func(a, b PresenceHost) int { return cmp.Compare(a.UserID, b.UserID) })
	return hosts
}

// flushPresence sends a game's hosts to its editor streams, as one payload
// marshalled once.
func (m *Manager) flushPresence(festID, gameID int64) {
	data, err := json.Marshal(struct {
		Hosts []PresenceHost `json:"hosts"`
	}{m.presenceSnapshot(festID, gameID)})
	if err != nil {
		log.Printf("presence: %v", err)
		return
	}
	ev := Event{FestID: festID, Name: "presence", Data: data}
	var chs []chan Event
	m.subMu.RLock()
	for ch, info := range m.subscribers[festID] {
		if info.Editor && info.GameID == gameID {
			chs = append(chs, ch)
		}
	}
	m.subMu.RUnlock()
	for _, ch := range chs {
		sendDropOldest(ch, ev)
	}
}
