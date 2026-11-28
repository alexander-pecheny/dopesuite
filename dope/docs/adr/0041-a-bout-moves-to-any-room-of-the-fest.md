---
status: accepted
date: 2026-11-28
---

# A бой moves to any room of the fest, and opens a venue there

ADR-0037 limited moving a бой to its game's venues: the numbers its scheme
deals. On 2026-11-28 crowlenok26 played the play-off of both Вопросики
games in rooms neither game's map had (Б-202, Б-209, Б-210), two at a time
in place of the scheme's one room per бой. The бой's dialog could not say
so, and the only way was to point a venue no active бой sat at to another
room, which also moved every finished бой at that number.

## Decision

- The бой's dialog offers its game's venues, then, under «Другие аудитории
  феста», the fest's rooms no venue of the game is in.
- `POST …/matches/<code>/venue` takes `{room, hosts}` as well as
  `{number, hosts}`; `room` is a room's id or title, as the venue map takes
  it. The бой moves to the game's venue in that room: the lowest number its
  map puts there, or, when none is, the number after every one the game has
  (dealt, seated or mapped), whose map row is written in the same write as
  the move. A room the fest has no room for is refused.
- A venue so opened is one of the game's venues while a бой sits there, as
  any seated number already was (`rooms.GameNumbers`). Its map row stays
  when the бой moves away, unlisted, so a бой moved back reuses the number;
  only rows with no room and no hosts are ever dropped.
- The write runs in the edit batcher like every бой edit; the handler then
  sends the fest's `venues:` signal, so open pages read the venues again.

## Consequences

- Finished бои keep their rooms: nothing repoints a venue another бой uses.
- A game's venue list can outgrow its scheme's `venues: N`; the Площадки
  tab shows the opened numbers like the dealt ones.
