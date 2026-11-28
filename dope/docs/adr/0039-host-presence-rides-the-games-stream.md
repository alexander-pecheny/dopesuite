---
status: accepted
date: 2026-11-28
---

# Host presence rides the game's stream, batched, and the stream is the heartbeat

Hosts see each other's cursors on a game's sheet. Until now every host tab
opened a second SSE stream, `/host-events`, for the whole fest, and posted its
cursor on every move and again every 5 s as a heartbeat, which browsers used
to drop a cursor after 16 s of silence. Each post went straight to every host
of the fest, hosts of other games included. On 2026-11-28, with two fests
live on one vCPU, those posts were about 40% of all requests (about 4.7/s
from 20 hosts, most of them heartbeats), and the fan-out grew with the square
of the hosts.

## Decision

- **One stream.** Presence goes down the game's own `/events` stream as a
  `presence` event, only to the stream's editors on that game. `/host-events`
  is gone.
- **Batched like edits.** `POST /api/fest/{fest}/games/{game}/presence` only
  records where the host is (`realtime.SetPresence`). Once per
  `realtime.PresenceWindow` (150 ms, the edit batch window) the game's hosts
  get one event: the game's whole set of cursors, never a change, so an event
  a slow stream dropped is put right by the next.
- **The stream is the heartbeat.** A host is present while one of their
  editor streams on the game is open; the last one closing (the client left,
  or a keepalive write failed) takes them out of the next batch. There is no
  heartbeat and no expiry on the client.
- **The client says only what changed.** A cursor goes out 150 ms after the
  moves stop, and not at all when it is where the server has it. A hidden tab
  says so once and takes its cursor back when shown. A set that leaves the
  host out (a restart, a stream opened after the move) makes it say it again.

## Consequences

- An open page keeps its cursor shown for as long as it is open and visible,
  idle or not; the 16 s expiry used to hide an idle one only if it had
  stopped heartbeating, which an open tab never did.
- A host on a dead connection the server has not noticed stays shown until
  the next keepalive write fails (up to ~15 s), about as long as before.
- An editor's stream carries presence besides the state deltas, so its buffer
  is 16 events, not a viewer's 8.
- The cursor does not ride the edit requests. Typing into cells still posts
  the cursor as it moves, throttled and deduplicated; folding it into the
  edit batch would touch every edit endpoint for what remains.
