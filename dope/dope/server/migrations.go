package dopeserver

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"dope/dope/domain/flatgame"
	"dope/dope/domain/gamebuild"
	"dope/dope/domain/resolver"
	"dope/dope/domain/roster"
	"dope/dope/domain/schemedsl"
	"dope/dope/platform/util"
	"dope/dope/storage/auditmw"
	"dope/dope/storage/festaccess"
	"dope/dope/storage/migrate"
	"dope/dope/storage/store"
	dopestrings "dope/i18nstrings"

	"code.pecheny.me/pecheny/dopesuite/dopecore/schema"
)

// migrations is dope's schema, as a list (storage/schema): each step a
// version, a name and an Up, run once and recorded. Version 2 is the base —
// the create-table block and what had to run before it on the databases of
// 2025 — under the number it was always recorded as; 6, 7 and 20 were
// recorded without a step of their own and are not re-issued. A new step
// takes the next number and goes at the end.
// sloplint: ignore[magic-numbers] a step's version is its id in schema_versions, not a quantity
var migrations = []schema.Migration{
	{Version: 2, Name: "base schema", Up: func(db *sql.DB) error {
		if err := migrateLegacyFestSchema(db); err != nil {
			return err
		}
		// Drop the legacy audit_log AFTER triggers FIRST: later migration steps write
		// to audited tables (fests/users/organizers), and once audit_log is dropped
		// below those stale triggers would fail with "no such table: audit_log".
		if err := auditmw.DropLegacyAuditTriggers(db); err != nil {
			return err
		}
		// v20: the Participant rename (ADR-0007). It runs BEFORE the create-table
		// block below, because that block would otherwise create an empty
		// `participants` alongside the legacy `teams`, and the rename would mistake
		// that for an already-migrated database.
		if err := migrate.RunParticipantRename(db); err != nil {
			return err
		}
		_, err := db.Exec(`
create table if not exists schema_versions(
  version integer primary key,
  applied_at text not null
);

create table if not exists users(
  id integer primary key,
  telegram_user_id integer unique,
  telegram_username text,
  username text unique,
  is_system integer not null default 0,
  created_at text not null,
  updated_at text not null
);

create table if not exists invites(
  id integer primary key,
  code text not null unique,
  created_by integer not null references users(id),
  used_by integer references users(id),
  used_at text,
  created_at text not null,
  expires_at text not null
);

create table if not exists telegram_login_codes(
  id integer primary key,
  code text not null unique,
  kind text not null check (kind in ('register','login')),
  invite_id integer references invites(id),
  user_id integer references users(id),
  telegram_user_id integer,
  telegram_username text,
  created_at text not null,
  expires_at text not null,
  consumed_at text
);

create table if not exists sessions(
  id integer primary key,
  user_id integer not null references users(id) on delete cascade,
  token_hash text not null unique,
  created_at text not null,
  expires_at text not null,
  last_seen_at text not null
);

create table if not exists schemes(
  id integer primary key,
  slug text not null unique,
  title text not null,
  version integer not null,
  schema_json text not null,
  created_at text not null
);

create table if not exists fests(
  id integer primary key,
  slug text not null unique,
  title text not null,
  description text not null default '',
  rating_id integer,
  created_by integer references users(id),
  revision integer not null default 1,
  created_at text not null,
  updated_at text not null
);

create table if not exists fest_organizers(
  fest_id integer not null references fests(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  role text not null default 'admin' check (role in ('creator','admin','host')),
  added_at text not null,
  primary key(fest_id, user_id)
);

create table if not exists fest_teams(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  rating_id integer,
  name text not null,
  city text not null default '',
  position real not null,
  number integer,
  deleted integer not null default 0
);

create table if not exists fest_players(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  rating_id integer,
  first_name text not null,
  last_name text not null default ''
);

create table if not exists fest_team_players(
  team_id integer not null references fest_teams(id) on delete cascade,
  player_id integer not null references fest_players(id) on delete cascade,
  roster_order integer not null,
  primary key(team_id, player_id)
);

create table if not exists game_player_team_overrides(
  fest_id integer not null references fests(id) on delete cascade,
  game_id integer not null references games(id) on delete cascade,
  player_id integer not null references fest_players(id) on delete cascade,
  source_team_id integer not null references fest_teams(id) on delete cascade,
  override_team_id integer not null references fest_teams(id) on delete cascade,
  created_at text not null,
  updated_at text not null,
  primary key(fest_id, game_id, player_id)
);

-- The game-side Participant registry: whoever occupies a Slot and is scored.
-- The roster column says which Fest roster the row was drawn from — a team, or
-- one player in an individual format (individual SI). See ADR-0007.
create table if not exists participants(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  roster text not null default 'team' check (roster in ('team','player')),
  name text not null,
  city text not null default '',
  fest_team_id integer references fest_teams(id),
  fest_player_id integer references fest_players(id)
);

create table if not exists players(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  first_name text not null,
  last_name text not null default ''
);

create table if not exists participant_players(
  participant_id integer not null references participants(id) on delete cascade,
  player_id integer not null references players(id) on delete cascade,
  roster_order integer not null,
  primary key(participant_id, player_id)
);

create table if not exists games(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  code text not null,
  title text not null,
  game_type text not null,
  position integer not null,
  scheme_id integer references schemes(id),
  scheme_json text not null default '{}',
  status text not null default 'pending',
  team_list_source text not null default 'fest' check (team_list_source in ('fest','game')),
  roster_source text not null default 'fest' check (roster_source in ('fest','game')),
  revision integer not null default 1,
  created_at text not null,
  updated_at text not null,
  unique(fest_id, code)
);

create table if not exists game_participants(
  game_id integer not null references games(id) on delete cascade,
  participant_id integer not null references participants(id) on delete cascade,
  position integer not null,
  number integer not null default 0,
  primary key(game_id, participant_id)
);

create table if not exists game_team_players(
  game_id integer not null references games(id) on delete cascade,
  participant_id integer not null references participants(id) on delete cascade,
  player_id integer not null references players(id) on delete cascade,
  roster_order integer not null,
  primary key(game_id, participant_id, player_id)
);

create table if not exists game_assignments(
  game_id integer not null references games(id) on delete cascade,
  basket integer not null,
  number integer not null,
  participant_id integer references participants(id),
  primary key(game_id, basket, number)
);

create table if not exists venues(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  number integer not null,
  title text not null,
  created_at text not null,
  updated_at text not null,
  unique(fest_id, number)
);

create table if not exists stages(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  game_id integer not null references games(id) on delete cascade,
  code text not null,
  title text not null,
  stage_type text not null,
  position integer not null,
  status text not null default 'active',
  config_json text not null default '{}',
  block_code text not null default '',
  wave_index integer not null default 0,
  group_code text not null default '',
  unique(game_id, code)
);

create table if not exists matches(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  game_id integer not null references games(id) on delete cascade,
  stage_id integer not null references stages(id) on delete cascade,
  code text not null,
  title text not null,
  position integer not null,
  round integer not null default 0,
  wave integer not null default 0,
  participant_count integer not null,
  venue_id integer references venues(id),
  status text not null default 'active',
  revision integer not null default 1,
  unique(game_id, code)
);

create table if not exists match_slots(
  id integer primary key,
  match_id integer not null references matches(id) on delete cascade,
  slot_index integer not null,
  source_type text not null check (source_type in ('seed','from_match','reseed','placeholder')),
  source_ref_json text not null default '{}',
  participant_id integer references participants(id),
  locked integer not null default 0,
  unique(match_id, slot_index)
);

create table if not exists match_results(
  match_id integer not null references matches(id) on delete cascade,
  participant_id integer not null references participants(id) on delete cascade,
  place real not null default 0,
  total integer not null default 0,
  plus integer not null default 0,
  tiebreak integer not null default 0,
  metrics_json text not null default '{}',
  primary key(match_id, participant_id)
);

-- journal is the single forward edit log: it is BOTH the durable, replayable
-- record of every mutation AND the source of the events streamed to viewers
-- (it replaces the old write-only "events" table). Each row is one edit, keyed
-- by a per-fest monotonic seq (the fest revision at append time). op is a DSL
-- opcode (see journal_dsl.go) and payload is the compact edit content, which is
-- also what gets broadcast over SSE. Finished runs are folded into
-- journal_segment (zstd) by the archiver; the hot table stays small and the log
-- never expires. See journal_dsl.go / journal_replay.go / journal_archive.go.
create table if not exists journal(
  id            integer primary key,
  fest_id       integer references fests(id) on delete cascade,
  game_id       integer,
  seq           integer not null,
  ts            text not null,
  actor_user_id integer,
  request_id    text,
  op            integer not null,
  payload       blob not null default x'',
  created_at    text not null
);
create index if not exists journal_fest_seq on journal(fest_id, seq);

-- journal_dict interns table/column names and request-ids to small ids so cold
-- segments stay compact (also used by the audit_log converter).
create table if not exists journal_dict(
  id  integer primary key,
  str text not null unique
);

-- journal_segment holds contiguous runs of journal rows folded into one
-- zstd-compressed DSL stream by the archiver. Append-only; never pruned.
create table if not exists journal_segment(
  id          integer primary key,
  fest_id     integer not null,
  seq_start   integer not null,
  seq_end     integer not null,
  dsl_version integer not null,
  n_records   integer not null,
  blob        blob not null,
  created_at  text not null
);

-- journal_checkpoint stores sparse full-state snapshots of a single GAME so
-- replay/revert never has to start from the literal beginning. Revert is
-- per-game (games are independent units); the checkpoint at a game's first seq
-- is its genesis. seq is the fest revision at capture time.
create table if not exists journal_checkpoint(
  game_id     integer not null,
  seq         integer not null,
  state_blob  blob not null,
  dsl_version integer not null,
  created_at  text not null,
  primary key(game_id, seq)
);

create trigger if not exists participant_players_max_9
before insert on participant_players
when (select count(*) from participant_players where participant_id = new.participant_id) >= 9
begin
  select raise(abort, 'team roster is limited to 9 players');
end;

create trigger if not exists game_team_players_max_9
before insert on game_team_players
when (select count(*) from game_team_players where game_id = new.game_id and participant_id = new.participant_id) >= 9
begin
  select raise(abort, 'team roster is limited to 9 players');
end;

create trigger if not exists fest_team_players_max_9
before insert on fest_team_players
when (select count(*) from fest_team_players where team_id = new.team_id) >= 9
begin
  select raise(abort, 'team roster is limited to 9 players');
end;

`)
		if err != nil {
			return err
		}
		return nil
	}},
	{Version: 3, Name: "journal reconciled, legacy events and audit_log dropped, fest dates and publicity, organizer roles", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fests", []store.ColumnSpec{
			{Name: "start_date", Type: "TEXT"},
			{Name: "end_date", Type: "TEXT"},
			{Name: "is_public", Type: "INTEGER NOT NULL DEFAULT 0"},
		}); err != nil {
			return err
		}
		// The old write-only "events" table is superseded by "journal" (created
		// above). Nothing ever read events back, so it is dropped outright rather
		// than migrated.
		if _, err := db.Exec(`drop table if exists events`); err != nil {
			return err
		}
		// The legacy before/after-snapshot audit_log + its support table are retired;
		// the forward journal (with row-op triggers + per-game checkpoints) is now the
		// durable edit log. Existing audit_log data can be archived first with the
		// `convert-audit` subcommand; here we drop it so it stops consuming space.
		if _, err := db.Exec(`drop table if exists audit_log`); err != nil {
			return err
		}
		if _, err := db.Exec(`drop table if exists audit_trigger_state`); err != nil {
			return err
		}
		// Early-adopter journal tables (created before per-game scoping) miss the
		// game_id column / use the old per-fest checkpoint key. CREATE IF NOT EXISTS
		// won't alter them, so reconcile here. The journal hot rows are preserved
		// (game_id backfills as NULL for old semantic-event rows); the checkpoint
		// cache is rebuilt by backfillGameCheckpoints, so dropping a stale-shaped one
		// is safe.
		if err := store.AddColumnsIfMissing(db, "journal", []store.ColumnSpec{{Name: "game_id", Type: "integer"}}); err != nil {
			return err
		}
		// Created after the game_id column exists (it indexes that column), so it
		// can't run inside the CREATE block above on an early-adopter journal.
		if _, err := db.Exec(`create index if not exists journal_game_seq on journal(game_id, seq)`); err != nil {
			return err
		}
		// The backfill below correlates journal rows by request_id; without an index
		// it degrades to a full table scan per candidate row (O(n²)), which on a
		// large prod journal pegs a CPU core for minutes and blocks startup (the
		// HTTP server only binds after migrateDB returns). Create it first.
		if _, err := db.Exec(`create index if not exists journal_request_id on journal(request_id)`); err != nil {
			return err
		}
		// Backfill game_id on semantic event rows recorded before they were
		// attributed, borrowing it from a row-op of the same request — so the
		// per-game history shows those earlier edits with descriptions. Idempotent.
		if _, err := db.Exec(`
update journal set game_id = (
  select j2.game_id from journal j2
  where j2.request_id = journal.request_id and j2.game_id is not null limit 1)
where game_id is null and request_id is not null
  and exists (select 1 from journal j3
    where j3.request_id = journal.request_id and j3.game_id is not null)`); err != nil {
			return err
		}
		// Backfill fest_id on journal rows where the row-op trigger could not resolve
		// the owning fest at write time (it stored NULL), borrowing it from the game.
		// A single NULL fest_id used to abort every archiver pass, so these rows would
		// otherwise pin the hot tail and grow the DB without bound. Idempotent.
		if _, err := db.Exec(`
update journal set fest_id = (select g.fest_id from games g where g.id = journal.game_id)
where fest_id is null and game_id is not null
  and exists (select 1 from games g where g.id = journal.game_id and g.fest_id is not null)`); err != nil {
			return err
		}
		if !store.ColumnExists(db, "journal_checkpoint", "game_id") {
			if _, err := db.Exec(`drop table if exists journal_checkpoint`); err != nil {
				return err
			}
			if _, err := db.Exec(`create table if not exists journal_checkpoint(
  game_id integer not null, seq integer not null, state_blob blob not null,
  dsl_version integer not null, created_at text not null, primary key(game_id, seq))`); err != nil {
				return err
			}
		}
		if err := festaccess.MigrateFestOrganizerRoles(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 4, Name: "games.state_json", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{
			{Name: "state_json", Type: "TEXT NOT NULL DEFAULT '{}'"},
		}); err != nil {
			return err
		}
		return nil
	}},
	{Version: 5, Name: "users password hash and salt", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "users", []store.ColumnSpec{
			{Name: "password_hash", Type: "TEXT"},
			{Name: "password_salt", Type: "TEXT"},
		}); err != nil {
			return err
		}
		return nil
	}},
	{Version: 8, Name: "fest_teams.number", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fest_teams", []store.ColumnSpec{
			{Name: "number", Type: "INTEGER"},
		}); err != nil {
			return err
		}
		if _, err := db.Exec(`create unique index if not exists fest_teams_fest_number_idx on fest_teams(fest_id, number) where number is not null`); err != nil {
			return err
		}
		return nil
	}},
	{Version: 9, Name: "fest_teams.deleted, games.slug", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fest_teams", []store.ColumnSpec{
			{Name: "deleted", Type: "INTEGER NOT NULL DEFAULT 0"},
		}); err != nil {
			return err
		}
		if err := store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{
			{Name: "slug", Type: "TEXT"},
		}); err != nil {
			return err
		}
		if _, err := db.Exec(`create unique index if not exists games_fest_slug_idx on games(fest_id, slug) where slug is not null`); err != nil {
			return err
		}
		return nil
	}},
	{Version: 10, Name: "fests.slug nullable", Up: func(db *sql.DB) error {
		if err := relaxFestSlugNotNull(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 11, Name: "game_player_team_overrides", Up: func(db *sql.DB) error {
		if _, err := db.Exec(`
create table if not exists game_player_team_overrides(
  fest_id integer not null references fests(id) on delete cascade,
  game_id integer not null references games(id) on delete cascade,
  player_id integer not null references fest_players(id) on delete cascade,
  source_team_id integer not null references fest_teams(id) on delete cascade,
  override_team_id integer not null references fest_teams(id) on delete cascade,
  created_at text not null,
  updated_at text not null,
  primary key(fest_id, game_id, player_id)
);
create index if not exists game_player_team_overrides_game_idx on game_player_team_overrides(game_id);
`); err != nil {
			return err
		}
		return nil
	}},
	{Version: 12, Name: "audit_ctx", Up: func(db *sql.DB) error {
		if err := auditmw.InstallAuditSchema(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 13, Name: "fest team numbers backfilled", Up: func(db *sql.DB) error {
		// v13: backfill team numbers so every active fest_team has one. Team number
		// is the universal team identity across game formats; an editing guard
		// blocks play until teams are numbered, and this backfill makes existing
		// fests editable without a manual re-number. Gated on the version row so it
		// runs exactly once and does not undo an intentional later "clear numbers".
		if err := backfillFestTeamNumbers(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 14, Name: dopestrings.Default.Server.Migration.V14(), Up: func(db *sql.DB) error {
		// v14: give the EK game-scoped `teams` table a `number` natural key (the same
		// universal team identity OD/KSI use). teams.id stays the physical FK for
		// gameplay rows (ON DELETE CASCADE preserved); number drives seed matching so
		// re-seeding follows teams by identity and same-named teams stay distinct.
		// Nullable: scheme-defined teams without a printed number keep working.
		if err := store.AddColumnsIfMissing(db, "participants", []store.ColumnSpec{
			{Name: "number", Type: "INTEGER"},
		}); err != nil {
			return err
		}
		// Numbering is per Kind: team 12 and player 12 are different
		// identities, and a fest that runs both a team format and an individual one
		// numbers each from 1. A single fest-wide number space would have the
		// individual game claim the teams' rows (ADR-0007).
		if _, err := db.Exec(`drop index if exists participants_fest_number_idx`); err != nil {
			return err
		}
		if _, err := db.Exec(`create unique index if not exists participants_fest_roster_number_idx
  on participants(fest_id, roster, number) where number is not null`); err != nil {
			return err
		}
		if err := backfillEKParticipantNumbers(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 15, Name: "games.random_seed", Up: func(db *sql.DB) error {
		// v15: give each game a fixed random_seed. Reseed lots are now
		// derived deterministically from this seed, so a reseed recomputes identically
		// every time and an untick/retick (or any unrelated edit) can never reshuffle a
		// tie. Backfill a distinct random seed for every existing game exactly once;
		// new games get one at creation.
		if err := store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{
			{Name: "random_seed", Type: "TEXT NOT NULL DEFAULT ''"},
		}); err != nil {
			return err
		}
		// Seed every newly-created game once, regardless of which insert path made it
		// (SQLite disallows a non-constant column default like randomblob, so a trigger
		// fills it). The update doesn't re-fire this AFTER INSERT trigger, so no loop.
		if _, err := db.Exec(`
create trigger if not exists games_random_seed_default
after insert on games
when new.random_seed = ''
begin
  update games set random_seed = lower(hex(randomblob(16))) where id = new.id;
end`); err != nil {
			return err
		}
		if _, err := db.Exec(`update games set random_seed = lower(hex(randomblob(16))) where random_seed = ''`); err != nil {
			return err
		}
		return nil
	}},
	{Version: 16, Name: "screen settings, telegram names", Up: func(db *sql.DB) error {
		// v16: per-game screen (projector board) display settings — colours, font
		// scale, column-count override, city/country toggles. Stored as an opaque
		// JSON blob so all hosts of a game share one configuration (the screen is a
		// shared projector, not a per-browser preference).
		if err := store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{
			{Name: "screen_settings_json", Type: "TEXT NOT NULL DEFAULT '{}'"},
		}); err != nil {
			return err
		}
		// Open Telegram registration: the visitor's public name (so the operator can
		// reach them via the bot). No storage quota — dope has no user uploads.
		// desired_username stays nullable and unused (the handshake collects the
		// username at claim time); it remains only because this step already shipped.
		if err := store.AddColumnsIfMissing(db, "users", []store.ColumnSpec{
			{Name: "telegram_name", Type: "TEXT"},
		}); err != nil {
			return err
		}
		if err := store.AddColumnsIfMissing(db, "telegram_login_codes", []store.ColumnSpec{
			{Name: "telegram_name", Type: "TEXT"},
			{Name: "desired_username", Type: "TEXT"},
		}); err != nil {
			return err
		}
		return nil
	}},
	{Version: 17, Name: "the unified model: stage kind, match state, participant kind, stage_standings", Up: func(db *sql.DB) error {
		// v17: the unified-model schema (docs/unified-model.md, ADR-0001/0002).
		// Stages carry a registered kind (backfilled from the legacy stage_type,
		// whose values 'matches'/'reseed' are both registered kinds), matches carry
		// the per-match Protocol state blob, games declare their participant kind,
		// and stage_standings generalises reseed_entries to every ranking stage.
		if err := store.AddColumnsIfMissing(db, "stages", []store.ColumnSpec{
			{Name: "kind", Type: "TEXT NOT NULL DEFAULT ''"},
		}); err != nil {
			return err
		}
		if _, err := db.Exec(`update stages set kind = stage_type where kind = ''`); err != nil {
			return err
		}
		if err := store.AddColumnsIfMissing(db, "matches", []store.ColumnSpec{
			{Name: "state_json", Type: "TEXT NOT NULL DEFAULT '{}'"},
		}); err != nil {
			return err
		}
		// place_override was v17's home for host pins; v19 drains it into the state
		// blob. The column stays so an old DB still parses — nothing writes it.
		if err := store.AddColumnsIfMissing(db, "match_results", []store.ColumnSpec{
			{Name: "place_override", Type: "REAL"},
		}); err != nil {
			return err
		}
		if err := store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{
			{Name: "participant_kind", Type: "TEXT NOT NULL DEFAULT 'team'"},
			{Name: "scheme_dsl", Type: "TEXT NOT NULL DEFAULT ''"},
		}); err != nil {
			return err
		}
		if _, err := db.Exec(`
create table if not exists stage_standings(
  stage_id integer not null references stages(id) on delete cascade,
  rank integer not null,
  participant_id integer not null,
  metrics_json text not null default '{}',
  primary key(stage_id, rank))`); err != nil {
			return err
		}
		return nil
	}},
	{Version: 18, Name: "unified-model data conversion", Up: func(db *sql.DB) error {
		// v18: the unified-model data conversion (ADR-0004) — a one-shot rewrite of
		// legacy relational state, journal records, checkpoints and cold segments.
		// The heavy lifting lives in storage/migrate; unlike the idempotent DDL
		// steps above it is gated on its version row so it runs exactly once.
		if err := migrate.RunUnifyConversion(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 19, Name: "pins into Protocol state", Up: func(db *sql.DB) error {
		// v19: pins become Protocol state (ADR-0005). Host place overrides move out of
		// match_results and into the per-match state blob, one match per transaction,
		// leaving match_results as the scorer's output alone.
		if err := migrate.RunPinBackfill(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 21, Name: "stage grain: block, wave, group; match round and wave", Up: func(db *sql.DB) error {
		// v21: the schedule says where it sits. A stage row is usually a Wave, so it
		// names its Block, its turn at the tables and — round-robin only — the Group
		// it ranks. A Group is the exception: it holds one table from its first Match
		// to its last, so its stage spans every Round and every Wave, and both of
		// those coordinates sit on the Match instead. Existing rows stay blank: a game
		// compiled
		// before this knows its shape only through its stage codes, and guessing
		// coordinates back out of `s1-g7` is the habit these columns exist to end.
		if err := store.AddColumnsIfMissing(db, "stages", []store.ColumnSpec{
			{Name: "block_code", Type: "TEXT NOT NULL DEFAULT ''"},
			{Name: "wave_index", Type: "INTEGER NOT NULL DEFAULT 0"},
			{Name: "group_code", Type: "TEXT NOT NULL DEFAULT ''"},
		}); err != nil {
			return err
		}
		if err := store.AddColumnsIfMissing(db, "matches", []store.ColumnSpec{
			{Name: "round", Type: "INTEGER NOT NULL DEFAULT 0"},
			{Name: "wave", Type: "INTEGER NOT NULL DEFAULT 0"},
		}); err != nil {
			return err
		}
		return nil
	}},
	{Version: 22, Name: "game_participants.number", Up: func(db *sql.DB) error {
		// v22: a Participant's playing number belongs to its Game (ADR-0009). A Fest
		// registers teams; a Game seats some of them and numbers those from 1, so the
		// same team is 2 in the EK and 4 in the OD. Existing rows keep number 0
		// until their game is next compiled — a Game that has never had an entrant
		// list is not improved by inventing one.
		if err := store.AddColumnsIfMissing(db, "game_participants", []store.ColumnSpec{
			{Name: "number", Type: "INTEGER NOT NULL DEFAULT 0"},
		}); err != nil {
			return err
		}
		return nil
	}},
	{Version: 23, Name: "pods rank themselves", Up: func(db *sql.DB) error {
		// v23: a pod ranks itself. Pods were compiled as hand-drawn «matches»
		// stages and ranked in the browser; now the «de» Ranker writes their table
		// like every other Group's, so the rows are retagged and ranked once. Only
		// a Group of a manual stage is a pod — the grain says which.
		if err := rankPodsBackfill(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 24, Name: "matches.letter dealt, rr grain from codes", Up: func(db *sql.DB) error {
		// v24: a Match carries its letter in the store, dealt at compile time, so a
		// URL can say BU and the view need not compute it. Existing games get
		// theirs dealt once, in schedule order, skipping the Matches that were never
		// called one (a title that does not match boutTitle — the written qualifier); a group
		// stage from before grain existed gets its Block and Group from its code
		// the one last time, so no page has to.
		if err := store.AddColumnsIfMissing(db, "matches", []store.ColumnSpec{
			{Name: "letter", Type: "TEXT NOT NULL DEFAULT ''"},
		}); err != nil {
			return err
		}
		if err := dealLettersBackfill(db); err != nil {
			return err
		}
		if _, err := db.Exec(`
update stages set block_code = substr(code, 1, instr(code, '-g') - 1), group_code = substr(code, instr(code, '-g') + 2)
where kind = 'rr' and block_code = '' and code glob 's[0-9]*-g[0-9]*'`); err != nil {
			return err
		}
		return nil
	}},
	{Version: 25, Name: "pasted schemes' kinds and letters", Up: func(db *sql.DB) error {
		// v25: a pasted scheme's stages carry their Kind and its Matches their letters
		// now that gamebuild writes them (Materialise). Games imported before then
		// read their Kinds back from scheme_json once, and a game without a single
		// letter is dealt them the way v24 dealt everyone's.
		if err := pastedKindsBackfill(db); err != nil {
			return err
		}
		if err := dealLettersBackfill(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 26, Name: "flat games seated and ranked", Up: func(db *sql.DB) error {
		// v26: a flat game is a Structure like every other — its 'main' Block is
		// the flat Kind, its Match seats the document's teams, the Protocol scores
		// it and the Block ranks into stage_standings (flatgame). Every OD and
		// KSI from before is settled once.
		if err := settleFlatGamesBackfill(db); err != nil {
			return err
		}
		return nil
	}},
	{Version: 27, Name: "fest_teams.country", Up: func(db *sql.DB) error {
		// v27: the ISO-3166 code of the team's town, so the screen draws a flag
		// from what rating.chgk.info says rather than from a list of cities kept
		// by hand. Filled on import; empty for every team imported before.
		return store.AddColumnsIfMissing(db, "fest_teams", []store.ColumnSpec{
			{Name: "country", Type: "TEXT"},
		})
	}},
	{Version: 28, Name: "fest_team_flags", Up: func(db *sql.DB) error {
		// v28: a fest team carries its Flags — the rating site's «Школьная
		// команда», «Европа» — and every distinct Flag among a fest's teams offers
		// a Division to look at (ADR-0020). One row per Flag per team, in the order
		// the source listed them; rating_flag_id is null for a hand-typed one.
		// Nothing to backfill: no fest has ever had a Flag.
		if _, err := db.Exec(`
create table if not exists fest_team_flags(
  id integer primary key,
  team_id integer not null references fest_teams(id) on delete cascade,
  position integer not null,
  rating_flag_id integer,
  short text not null,
  full text not null,
  unique(team_id, short)
);
create index if not exists fest_team_flags_team_idx on fest_team_flags(team_id, position);
`); err != nil {
			return err
		}
		return nil
	}},
	{Version: 29, Name: "participants.assembled", Up: func(db *sql.DB) error {
		// v29: a Participant assembled for one format out of fest players — a
		// troika — rather than drawn from the rating roster (CONTEXT.md,
		// «Сборная»). Nothing to backfill: no fest has had one.
		return store.AddColumnsIfMissing(db, "participants", []store.ColumnSpec{
			{Name: "assembled", Type: "INTEGER NOT NULL DEFAULT 0"},
		})
	}},
	{Version: 30, Name: "password_resets", Up: func(db *sql.DB) error {
		// v30: a link the admin makes on /admin/password_reset so somebody who
		// forgot their password can set a new one. Only the sha256 of the token
		// is kept, like a session's. A link works once and until expires_at.
		_, err := db.Exec(`
create table if not exists password_resets(
  id integer primary key,
  token_hash text not null unique,
  user_id integer not null references users(id) on delete cascade,
  created_by integer references users(id) on delete set null,
  created_at text not null,
  expires_at text not null,
  used_at text
);
create index if not exists password_resets_user_idx on password_resets(user_id);
`)
		return err
	}},
	{Version: 31, Name: "merge the two Disamone accounts", Up: mergeDisamoneAccounts},
	{Version: 32, Name: "usernames unique ignoring case", Up: usernamesUniqueIgnoringCase},
	{Version: 33, Name: "api_tokens", Up: func(db *sql.DB) error {
		// v33: month-lived bearer tokens, minted on /profile, that act as the
		// user on the API — xy's model (ADR-0021). Only the sha256 is kept.
		_, err := db.Exec(`
create table if not exists api_tokens(
  id integer primary key,
  user_id integer not null references users(id) on delete cascade,
  token_hash text not null unique,
  label text,
  created_at text not null,
  expires_at text not null,
  revoked_at text,
  last_used_at text
);
create index if not exists api_tokens_user_idx on api_tokens(user_id);
`)
		return err
	}},
	{Version: 34, Name: "a troika's head team and division", Up: assembledHeadTeamAndDivision},
	{Version: 35, Name: "participants.game_id", Up: func(db *sql.DB) error {
		// v35: a one-off entrant (CONTEXT.md) belongs to one Game: the host typed
		// its name on that Game's Участники tab. It is not in the fest roster,
		// no other Game offers it, and a fest-wide lookup by name never finds
		// it. Every Participant there was before stays NULL, so there is
		// nothing to backfill.
		return store.AddColumnsIfMissing(db, "participants", []store.ColumnSpec{
			{Name: "game_id", Type: "INTEGER REFERENCES games(id) ON DELETE CASCADE"},
		})
	}},
	{Version: 36, Name: "a game roster the host kept by hand", Up: func(db *sql.DB) error {
		// v36: game_team_players rows the host wrote on the game's roster tab.
		// A team whose rows carry hand = 1 plays this Game with exactly those
		// players, whatever the fest roster, a seed import or a player override
		// says. The other rows stay what overrides materialise. (v35 belongs to
		// the entrant list, built alongside.)
		return store.AddColumnsIfMissing(db, "game_team_players", []store.ColumnSpec{
			{Name: "hand", Type: "INTEGER NOT NULL DEFAULT 0"},
		})
	}},
	{Version: 37, Name: "fest_game_hosts", Up: func(db *sql.DB) error {
		// v37: which Games a host may run. A host with no rows here runs every
		// Game of the fest, as every host did before; one with rows runs only
		// those, and sees the rest as a viewer. Admins and the creator are never
		// restricted. Nothing to backfill: no host has been restricted yet.
		_, err := db.Exec(`
create table if not exists fest_game_hosts(
  fest_id integer not null references fests(id) on delete cascade,
  game_id integer not null references games(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  primary key(game_id, user_id)
);
create index if not exists fest_game_hosts_user_idx on fest_game_hosts(fest_id, user_id);
`)
		return err
	}},
	{Version: 38, Name: "the host's edits to the fest roster", Up: func(db *sql.DB) error {
		// v38: the fest roster is the rating import with the host's edits on top
		// (ADR-0024). A team made by hand, a name, city or Flags the host set, and
		// a rating team the host took off are marked on fest_teams; a player added
		// to or taken off a team is a row of fest_roster_edits, which an import
		// applies again; and every import saves the roster first, for its undo.
		// Every existing row is a rating row, so nothing needs a backfill.
		if err := store.AddColumnsIfMissing(db, "fest_teams", []store.ColumnSpec{
			{Name: "hand", Type: "INTEGER NOT NULL DEFAULT 0"},
			{Name: "hand_name", Type: "TEXT"},
			{Name: "hand_city", Type: "TEXT"},
			{Name: "hand_flags", Type: "INTEGER NOT NULL DEFAULT 0"},
			{Name: "hand_removed", Type: "INTEGER NOT NULL DEFAULT 0"},
		}); err != nil {
			return err
		}
		_, err := db.Exec(`
create table if not exists fest_roster_edits(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  team_id integer not null references fest_teams(id) on delete cascade,
  player_rating_id integer,
  first_name text not null,
  last_name text not null default '',
  action text not null check (action in ('add', 'remove')),
  created_at text not null
);
create index if not exists fest_roster_edits_team_idx on fest_roster_edits(team_id);
create table if not exists fest_roster_snapshots(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  reason text not null,
  roster_json text not null,
  created_at text not null
);
create index if not exists fest_roster_snapshots_fest_idx on fest_roster_snapshots(fest_id, id);
`)
		return err
	}},
	{Version: 39, Name: "a troika's place in the order of applications", Up: troikaApplicationOrder},
	// The зачёты a game does not show: the short names of the Flags whose
	// Divisions mean nothing there (ЧР in a КСИ), as a JSON list. Empty, the
	// game shows every Flag its teams carry.
	{Version: 40, Name: "a game's hidden divisions", Up: func(db *sql.DB) error {
		return store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{{Name: "hidden_divisions", Type: "TEXT"}})
	}},
	// When a bout starts, as the host types it ("10:30"): a schedule note shown
	// beside its venue. Empty, the bout shows no time.
	{Version: 41, Name: "a bout's start time", Up: func(db *sql.DB) error {
		return store.AddColumnsIfMissing(db, "matches", []store.ColumnSpec{{Name: "starts_at", Type: "TEXT"}})
	}},
	{Version: 42, Name: "a double elimination's bouts know their bracket", Up: bracketsBackfill},
	// v43: host invite links (ADR-0030), in the columns dopecore/invitelink
	// owns. A link names one Game and makes whoever follows it a host limited
	// to that Game; it goes with the Game.
	{Version: 43, Name: "game invite links", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
create table if not exists game_invites(
  id integer primary key,
  game_id integer not null references games(id) on delete cascade,
  code text not null unique,
  label text,
  created_by integer not null references users(id),
  created_at text not null,
  expires_at text,
  max_uses integer,
  requires_approval integer not null default 0,
  revoked_at text
);
create index if not exists game_invites_game_idx on game_invites(game_id);
create table if not exists game_invite_uses(
  id integer primary key,
  invite_id integer not null references game_invites(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  status text not null check (status in ('joined','pending','declined')),
  requested_at text not null,
  decided_at text,
  unique(invite_id, user_id)
);
`)
		return err
	}},
	// v44: a fest's type and its площадки (ADR-0031). A synch fest puts each
	// team on the площадка the rating site has it play at, and a Game on a
	// площадка seats only that площадка's teams; a regular fest has none.
	{Version: 44, Name: "fest types and площадки", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fests", []store.ColumnSpec{
			{Name: "kind", Type: "TEXT NOT NULL DEFAULT 'regular' CHECK (kind in ('regular','synch','multi'))"},
		}); err != nil {
			return err
		}
		if _, err := db.Exec(`
create table if not exists multifest_venues(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  title text not null,
  town text not null default '',
  rating_venue_id integer,
  rating_id integer,
  position integer not null default 0
);
create unique index if not exists multifest_venues_rating_idx on multifest_venues(fest_id, rating_venue_id) where rating_venue_id is not null;
`); err != nil {
			return err
		}
		if err := store.AddColumnsIfMissing(db, "fest_teams", []store.ColumnSpec{
			{Name: "multifest_venue_id", Type: "INTEGER REFERENCES multifest_venues(id) ON DELETE SET NULL"},
		}); err != nil {
			return err
		}
		// No foreign key on games: a venue goes only with its fest, which takes
		// its games along.
		return store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{{Name: "multifest_venue_id", Type: "INTEGER"}})
	}},
	{Version: 45, Name: "fest_teams.venue_number", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fest_teams", []store.ColumnSpec{{Name: "venue_number", Type: "INTEGER"}}); err != nil {
			return err
		}
		_, err := db.Exec(`create unique index if not exists fest_teams_venue_number_idx on fest_teams(multifest_venue_id, venue_number) where venue_number is not null`)
		return err
	}},
	// v46: a host limited to venues of a synch or multi fest, and the invite
	// links that make one (ADR-0032), the twins of fest_game_hosts and
	// game_invites.
	{Version: 46, Name: "venue hosts and venue invite links", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
create table if not exists fest_venue_hosts(
  fest_id integer not null references fests(id) on delete cascade,
  multifest_venue_id integer not null references multifest_venues(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  primary key(multifest_venue_id, user_id)
);
create index if not exists fest_venue_hosts_user_idx on fest_venue_hosts(fest_id, user_id);
create table if not exists venue_invites(
  id integer primary key,
  multifest_venue_id integer not null references multifest_venues(id) on delete cascade,
  code text not null unique,
  label text,
  created_by integer not null references users(id),
  created_at text not null,
  expires_at text,
  max_uses integer,
  requires_approval integer not null default 0,
  revoked_at text
);
create index if not exists venue_invites_venue_idx on venue_invites(multifest_venue_id);
create table if not exists venue_invite_uses(
  id integer primary key,
  invite_id integer not null references venue_invites(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  status text not null check (status in ('joined','pending','declined')),
  requested_at text not null,
  decided_at text,
  unique(invite_id, user_id)
);
`)
		return err
	}},
	// v47: who represents a venue on the rating site, to name its invite link.
	{Version: 47, Name: "multifest_venues.representative", Up: func(db *sql.DB) error {
		return store.AddColumnsIfMissing(db, "multifest_venues", []store.ColumnSpec{{Name: "representative", Type: "TEXT NOT NULL DEFAULT ''"}})
	}},
	// v48: a user's token for rating.chgk.info, which the export to it sends
	// as theirs. Unlike an API token it is stored whole, since dope uses it.
	{Version: 48, Name: "user_rating_tokens", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
create table if not exists user_rating_tokens(
  user_id integer primary key references users(id) on delete cascade,
  token text not null,
  saved_at text not null
);
`)
		return err
	}},
	// v49: a venue is the site's request to play there, since two requests
	// may name one site venue. A venue imported before this finds its request
	// on the next import.
	{Version: 49, Name: "multifest_venues.rating_request_id", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "multifest_venues", []store.ColumnSpec{{Name: "rating_request_id", Type: "INTEGER"}}); err != nil {
			return err
		}
		_, err := db.Exec(`
drop index if exists multifest_venues_rating_idx;
create unique index if not exists multifest_venues_request_idx on multifest_venues(fest_id, rating_request_id) where rating_request_id is not null;
`)
		return err
	}},
	// v50: the id a host's device gave a team it made offline, so that the
	// create it sends again on a flaky network finds the team it already made.
	{Version: 50, Name: "fest_teams.client_id", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fest_teams", []store.ColumnSpec{{Name: "client_id", Type: "TEXT"}}); err != nil {
			return err
		}
		_, err := db.Exec(`create unique index if not exists fest_teams_client_idx on fest_teams(fest_id, client_id) where client_id is not null`)
		return err
	}},
	// v51: contested answers. A host records a team's contested answer to an OD question;
	// the jury rules on each distinct answer to a question once, so a ruling is
	// keyed by the question and the answer, not by the team. The fest decides
	// whether its OD takes them (NULL: only a synch fest does), and the new
	// game_jury role is the one that rules besides the admins.
	{Version: 51, Name: "contested answers and game_jury", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fests", []store.ColumnSpec{{Name: "contested", Type: "INTEGER"}}); err != nil {
			return err
		}
		_, err := db.Exec(`
create table fest_organizers_v51(
  fest_id integer not null references fests(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  role text not null default 'admin' check (role in ('creator','admin','host','game_jury')),
  added_at text not null,
  primary key(fest_id, user_id)
);
insert into fest_organizers_v51(fest_id, user_id, role, added_at)
select fest_id, user_id, role, added_at from fest_organizers;
drop table fest_organizers;
alter table fest_organizers_v51 rename to fest_organizers;
create table if not exists od_contested(
  game_id integer not null references games(id) on delete cascade,
  question integer not null,
  fest_team_id integer not null references fest_teams(id) on delete cascade,
  answer text not null,
  created_by integer references users(id),
  created_at text not null,
  primary key(game_id, question, fest_team_id)
);
create table if not exists od_contested_rulings(
  game_id integer not null references games(id) on delete cascade,
  question integer not null,
  answer_key text not null,
  accepted integer not null,
  ruled_by integer references users(id),
  ruled_at text not null,
  primary key(game_id, question, answer_key)
);
`)
		return err
	}},
	// v52: links that make whoever follows them the fest's jury.
	{Version: 52, Name: "jury invite links", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
create table if not exists jury_invites(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  code text not null unique,
  label text,
  created_by integer not null references users(id),
  created_at text not null,
  expires_at text,
  max_uses integer,
  requires_approval integer not null default 0,
  revoked_at text
);
create index if not exists jury_invites_fest_idx on jury_invites(fest_id);
create table if not exists jury_invite_uses(
  id integer primary key,
  invite_id integer not null references jury_invites(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  status text not null check (status in ('joined','pending','declined')),
  requested_at text not null,
  decided_at text,
  unique(invite_id, user_id)
);
`)
		return err
	}},
	// The last version of each fact of a team, by its site id, that the fest
	// and rating.chgk.info agreed on (ADR-0036).
	{Version: 53, Name: "rating_sync_base", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
create table if not exists rating_sync_base(
  fest_id integer not null references fests(id) on delete cascade,
  rating_team integer not null,
  fact text not null check (fact in ('roster','flags','answers')),
  value text not null,
  primary key (fest_id, rating_team, fact)
);
`)
		return err
	}},
	{Version: 54, Name: "venue place and hosts", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
alter table venues add column place text not null default '';
alter table venues add column hosts text not null default '';
`)
		return err
	}},
	// The room went into the title, which is what the participants look
	// for: a venue that had a room takes it as its title, and its old title
	// (the hosts' names, on the fest that used it) becomes its hosts.
	{Version: 55, Name: "venue room is its title", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
update venues set hosts = case when hosts = '' then title else hosts end, title = place where place != '';
alter table venues drop column place;
`)
		return err
	}},
	// A Game may give a fest venue its own title and hosts; a field left
	// null is the fest's.
	{Version: 56, Name: "game venue overrides", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
create table game_venues(
  game_id integer not null references games(id) on delete cascade,
  venue_id integer not null references venues(id) on delete cascade,
  title text,
  hosts text,
  updated_at text not null,
  primary key(game_id, venue_id)
);
create index game_venues_venue_idx on game_venues(venue_id);
`)
		return err
	}},
	// A fest may name its bouts' venues by their titles (the rooms) rather
	// than by their numbers.
	{Version: 57, Name: "fest venue rooms", Up: func(db *sql.DB) error {
		_, err := db.Exec(`alter table fests add column venue_rooms integer not null default 0;`)
		return err
	}},
	// A Game may play at fewer venues than the fest (it hides some) or at
	// more (a venue of its own, which no other Game lists).
	{Version: 58, Name: "game-only and hidden venues", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
alter table venues add column game_id integer references games(id) on delete cascade;
alter table game_venues add column hidden integer not null default 0;
`)
		return err
	}},
	// A Game may draw its Сетка's columns wider (or narrower) than the
	// default; 0 keeps the default.
	{Version: 59, Name: "game grid width", Up: func(db *sql.DB) error {
		_, err := db.Exec(`alter table games add column grid_width integer not null default 0;`)
		return err
	}},
	// A player override moved one player to another team for some Games. A
	// Game's roster tab keeps a team's whole roster in that Game by hand,
	// which does the same and more, so the overrides become hand rosters and
	// go (CONTEXT.md, Game roster).
	{Version: 60, Name: "player overrides become hand rosters", Up: overridesToHandRosters},
	// A host may move a bout to another bout's slot of its Round: its wave,
	// its venue and its place in the order (CONTEXT.md, Bout slot). slot_of
	// names the compiled bout whose slot it plays in, '' for its own, so a
	// recompile deals the slots again and keeps the moves.
	{Version: 61, Name: "bout slot moves", Up: func(db *sql.DB) error {
		_, err := db.Exec(`alter table matches add column slot_of text not null default '';`)
		return err
	}},
	// The Divisions whose teams a game ranks out of competition: the short names of the
	// Flags (coaches' teams at a school championship), as a JSON list. Those
	// teams stand below everyone else in the whole field, with no place there.
	{Version: 62, Name: "a game's divisions outside the standings", Up: func(db *sql.DB) error {
		return store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{{Name: "outside_divisions", Type: "TEXT"}})
	}},
	// Contested answers and venue names by room are a Game's settings, not
	// the fest's: each Game starts as its fest was set. A Game's contested
	// stays NULL where its fest's was (only a synch fest's Games take them).
	// The fests' two columns stay, unread.
	{Version: 63, Name: "contested and venue rooms per game", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "games", []store.ColumnSpec{{Name: "contested", Type: "INTEGER"}}); err != nil {
			return err
		}
		_, err := db.Exec(`
alter table games add column venue_rooms integer not null default 0;
update games set contested = (select f.contested from fests f where f.id = games.fest_id),
  venue_rooms = (select f.venue_rooms from fests f where f.id = games.fest_id);
`)
		return err
	}},
	// A flat Game seats the fest's whole roster until the host gives it a
	// list of its own (roster.SetOwnTeamsTx): own_teams says it has one, and
	// game_teams holds who is on it.
	{Version: 64, Name: "a flat game's own team list", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
alter table games add column own_teams integer not null default 0;
create table game_teams (
  game_id integer not null references games(id) on delete cascade,
  team_id integer not null references fest_teams(id) on delete cascade,
  primary key (game_id, team_id)
);
`)
		return err
	}},
	// A flat Game's separate list is the Game's own teams, not a pick of the
	// fest's: own_roster holds them as JSON (roster.OwnTeam), and game_teams,
	// which no Game had used, goes.
	{Version: 65, Name: "a flat game's separate team list", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
alter table games add column own_roster text not null default '';
drop table game_teams;
`)
		return err
	}},
	// A fest's rooms and each game's venue map (ADR-0037): the fest-wide
	// numbered venues become rooms, every game's venues get the room and
	// hosts they showed, and a bout keeps its venue as a number. The old
	// table stays, renamed and unread, with matches.venue_id, which old
	// checkpoints still carry (journal.RestoreGameCheckpoint).
	{Version: 66, Name: "rooms and game venue maps", Up: roomsAndVenueMaps},
	// A flat Game follows a source and adds overrides (ADR-0038): teams_from
	// is the Game it takes its teams from (0: the rating site), overrides its
	// changes in order (roster.Override), and roster_numbers each team's
	// number at the last fold, by key, which carries answers to a new number.
	{Version: 67, Name: "a flat game's source and overrides", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
alter table games add column teams_from integer not null default 0;
alter table games add column overrides text not null default '';
alter table games add column roster_numbers text not null default '';
`)
		return err
	}},
	// A game that follows a source shows its teams under the names its
	// source and overrides give them (ADR-0038): game_team_names keeps the
	// name and city a team has in one game where they are not the
	// participant's own. It is derived, written again after every change, so
	// the journal leaves it out.
	{Version: 68, Name: "a game's own team names", Up: func(db *sql.DB) error {
		_, err := db.Exec(`
create table game_team_names (
  game_id integer not null references games(id) on delete cascade,
  participant_id integer not null references participants(id) on delete cascade,
  name text not null,
  city text not null default '',
  primary key (game_id, participant_id)
);
`)
		return err
	}},
	// A flat Game seated by number the fest team under each of its numbers,
	// so a Game whose own list numbered its teams unlike the fest kept its
	// results on the wrong teams (memory-v-msk's ОД). Settling every flat Game
	// again seats each team as itself (flatgame.seatFestNumbers).
	{Version: 69, Name: "a flat game seats each team as itself", Up: settleFlatGamesBackfill},
	// v70: a private fest's viewers. The viewer role sees the fest as anyone
	// sees a public one, and so does whoever holds the fest's view_token, the
	// secret of its link for viewers (NULL: no link).
	{Version: 70, Name: "fest viewers and the viewer link", Up: func(db *sql.DB) error {
		if err := store.AddColumnsIfMissing(db, "fests", []store.ColumnSpec{{Name: "view_token", Type: "TEXT"}}); err != nil {
			return err
		}
		_, err := db.Exec(`
create table fest_organizers_v70(
  fest_id integer not null references fests(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  role text not null default 'admin' check (role in ('creator','admin','host','game_jury','viewer')),
  added_at text not null,
  primary key(fest_id, user_id)
);
insert into fest_organizers_v70(fest_id, user_id, role, added_at)
select fest_id, user_id, role, added_at from fest_organizers;
drop table fest_organizers;
alter table fest_organizers_v70 rename to fest_organizers;
`)
		return err
	}},
}

// overridesToHandRosters keeps every Game's teams playing with whom they play
// it now. A Game whose overrides were copied into its own rosters
// (roster_source 'game') keeps by hand each team whose copy differs from the
// roster the team brought, and reads the brought rosters for the rest. In any
// other Game, the two teams an override moves a player between are kept by
// hand: the one without the player, the one with them. Then the overrides
// table is dropped.
func overridesToHandRosters(db *sql.DB) error {
	ctx := context.Background()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	copied, err := store.CollectRows(ctx, tx, `select id from games where roster_source = 'game'`, nil, scanMigrationID)
	if err != nil {
		return err
	}
	for _, gameID := range copied {
		if err := keepCopiedRostersByHand(ctx, tx, gameID); err != nil {
			return err
		}
	}
	if err := movesToHandRosters(ctx, tx); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `drop table game_player_team_overrides`); err != nil {
		return err
	}
	return tx.Commit()
}

func scanMigrationID(rows *sql.Rows) (int64, error) {
	var id int64
	return id, rows.Scan(&id)
}

// migrationRoster is a roster's people by name, the one way a Game's players
// and the fest's are matched.
type migrationRoster [][2]string

func (r migrationRoster) names() []string {
	out := make([]string, len(r))
	for i, p := range r {
		out[i] = store.JoinPlayerName(p[0], p[1])
	}
	slices.Sort(out)
	return out
}

func (r migrationRoster) sameAs(other migrationRoster) bool {
	return slices.Equal(r.names(), other.names())
}

func loadMigrationRosters(ctx context.Context, tx *sql.Tx, query string, args ...any) (map[int64]migrationRoster, error) {
	rows, err := store.CollectRows(ctx, tx, query, args, func(rows *sql.Rows) (struct {
		team   int64
		person [2]string
	}, error) {
		var r struct {
			team   int64
			person [2]string
		}
		return r, rows.Scan(&r.team, &r.person[0], &r.person[1])
	})
	if err != nil {
		return nil, err
	}
	out := map[int64]migrationRoster{}
	for _, r := range rows {
		out[r.team] = append(out[r.team], r.person)
	}
	return out, nil
}

// keepCopiedRostersByHand turns a Game's copied rosters into hand rosters
// where they differ from what the team brought, and drops the rest.
func keepCopiedRostersByHand(ctx context.Context, tx *sql.Tx, gameID int64) error {
	own, err := loadMigrationRosters(ctx, tx, `
select gtp.participant_id, p.first_name, p.last_name from game_team_players gtp join players p on p.id = gtp.player_id
where gtp.game_id = ? and gtp.hand = 0 order by gtp.participant_id, gtp.roster_order`, gameID)
	if err != nil {
		return err
	}
	brought, err := loadMigrationRosters(ctx, tx, `
select pp.participant_id, p.first_name, p.last_name from participant_players pp join players p on p.id = pp.player_id
where pp.participant_id in (select participant_id from game_team_players where game_id = ? and hand = 0)
order by pp.participant_id, pp.roster_order`, gameID)
	if err != nil {
		return err
	}
	hand, err := roster.HandRosterTeams(ctx, tx, gameID)
	if err != nil {
		return err
	}
	seated, err := migrationGameTeams(ctx, tx, gameID)
	if err != nil {
		return err
	}
	for participant, names := range own {
		if hand[participant] || !seated[participant] || names.sameAs(brought[participant]) {
			continue
		}
		if _, err := tx.ExecContext(ctx, `update game_team_players set hand = 1 where game_id = ? and participant_id = ?`, gameID, participant); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `delete from game_team_players where game_id = ? and hand = 0`, gameID); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `update games set roster_source = 'fest' where id = ?`, gameID)
	return err
}

// migrationGameTeams is the teams a Game has: those it names, and those its
// bouts seat.
func migrationGameTeams(ctx context.Context, tx *sql.Tx, gameID int64) (map[int64]bool, error) {
	ids, err := store.CollectRows(ctx, tx, `
select participant_id from game_participants where game_id = ?
union select ms.participant_id from match_slots ms join matches m on m.id = ms.match_id
where m.game_id = ? and ms.participant_id is not null`, []any{gameID, gameID}, scanMigrationID)
	out := map[int64]bool{}
	for _, id := range ids {
		out[id] = true
	}
	return out, err
}

// movesToHandRosters keeps by hand, in each Game an override names, the two
// teams it moves a player between, each with the fest roster of its fest team
// and the moves applied: that is who the Game read them as.
func movesToHandRosters(ctx context.Context, tx *sql.Tx) error {
	type move struct {
		festID, gameID, from, to int64
		player                   [2]string
	}
	moves, err := store.CollectRows(ctx, tx, `
select o.fest_id, o.game_id, o.source_team_id, o.override_team_id, fp.first_name, fp.last_name
from game_player_team_overrides o join fest_players fp on fp.id = o.player_id
join games g on g.id = o.game_id
where g.roster_source = 'fest' order by o.game_id, o.player_id`, nil, func(rows *sql.Rows) (move, error) {
		var m move
		return m, rows.Scan(&m.festID, &m.gameID, &m.from, &m.to, &m.player[0], &m.player[1])
	})
	if err != nil {
		return err
	}
	type key struct{ game, team int64 }
	kept := map[key]migrationRoster{}
	festOf := map[int64]int64{}
	var order []key
	festRoster := func(teamID int64) (migrationRoster, error) {
		rosters, err := loadMigrationRosters(ctx, tx, `
select ftp.team_id, p.first_name, p.last_name from fest_team_players ftp join fest_players p on p.id = ftp.player_id
where ftp.team_id = ? order by ftp.roster_order, p.id`, teamID)
		return rosters[teamID], err
	}
	for _, m := range moves {
		festOf[m.gameID] = m.festID
		for _, team := range []int64{m.from, m.to} {
			k := key{m.gameID, team}
			if _, ok := kept[k]; ok {
				continue
			}
			names, err := festRoster(team)
			if err != nil {
				return err
			}
			kept[k] = names
			order = append(order, k)
		}
		kept[key{m.gameID, m.from}] = slices.DeleteFunc(kept[key{m.gameID, m.from}], func(p [2]string) bool { return p == m.player })
		if !slices.Contains(kept[key{m.gameID, m.to}], m.player) {
			kept[key{m.gameID, m.to}] = append(kept[key{m.gameID, m.to}], m.player)
		}
	}
	for _, k := range order {
		if err := writeMigrationHandRoster(ctx, tx, festOf[k.game], k.game, k.team, kept[k]); err != nil {
			return err
		}
	}
	return nil
}

// writeMigrationHandRoster keeps a fest team's roster in a Game by hand, as
// these names, unless the Game does not seat the team or already keeps it.
func writeMigrationHandRoster(ctx context.Context, tx *sql.Tx, festID, gameID, festTeamID int64, names migrationRoster) error {
	participants, err := store.CollectRows(ctx, tx, `
select p.id from participants p
join fest_teams ft on ft.id = ?
where p.fest_id = ? and p.roster = 'team' and p.assembled = 0
  and (p.fest_team_id = ft.id or (p.fest_team_id is null and p.number = ft.number))
order by p.id`, []any{festTeamID, festID}, scanMigrationID)
	if err != nil {
		return err
	}
	seated, err := migrationGameTeams(ctx, tx, gameID)
	if err != nil {
		return err
	}
	hand, err := roster.HandRosterTeams(ctx, tx, gameID)
	if err != nil {
		return err
	}
	for _, participant := range participants {
		if !seated[participant] || hand[participant] || len(names) == 0 {
			continue
		}
		if _, err := tx.ExecContext(ctx, `delete from game_team_players where game_id = ? and participant_id = ?`, gameID, participant); err != nil {
			return err
		}
		for at, person := range names {
			playerID, err := roster.EnsureSeedPlayer(ctx, tx, festID, person[0], person[1])
			if err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
insert into game_team_players(game_id, participant_id, player_id, roster_order, hand) values(?, ?, ?, ?, 1)`,
				gameID, participant, playerID, at); err != nil {
				return err
			}
		}
		return nil
	}
	return nil
}

// bracketsBackfill gives the bouts of every double elimination compiled
// before bouts carried a bracket theirs (gamebuild.FillBracketsTx), one game
// at a time.
func bracketsBackfill(db *sql.DB) error {
	ctx := context.Background()
	ids, err := store.CollectRows(ctx, db, `select id from games where scheme_dsl like '%double_elimination%' order by id`, nil,
		func(rows *sql.Rows) (int64, error) {
			var id int64
			return id, rows.Scan(&id)
		})
	if err != nil {
		return err
	}
	for _, id := range ids {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		if err := gamebuild.FillBracketsTx(ctx, tx, id); err != nil {
			tx.Rollback()
			return fmt.Errorf("game %d: %w", id, err)
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

// troikaApplicationOrder gives every troika its place in the order its
// application came in (participants.applied, 1 first). The troika
// regulations break the last seeding tie by it («подавшей заявку ранее»), and
// a list taken from the troikas follows it. Troikas were only ever added in
// the order their lines were pasted, so a fest's troikas are numbered by id.
func troikaApplicationOrder(db *sql.DB) error {
	if err := store.AddColumnsIfMissing(db, "participants", []store.ColumnSpec{
		{Name: "applied", Type: "INTEGER"},
	}); err != nil {
		return err
	}
	_, err := db.Exec(`
update participants set applied = (
  select count(*) from participants other
  where other.fest_id = participants.fest_id and other.assembled = 1 and other.game_id is null
    and other.id <= participants.id)
where assembled = 1 and game_id is null and applied is null`)
	return err
}

// assembledHeadTeamAndDivision gives an assembled team (a troika) a stored head
// team, the fest team its places count for, and a stored division. Until now the
// head team was worked out from the players on every read, and a troika
// assembled from three teams had none. division is NULL while the troika
// follows its head team's Flags, and holds the host's choice otherwise, ” for
// no division. Each troika that has one derived team gets it as its head team.
// Only assembled rows are read, a fest at a time.
func assembledHeadTeamAndDivision(db *sql.DB) error {
	if err := store.AddColumnsIfMissing(db, "participants", []store.ColumnSpec{
		{Name: "head_team_id", Type: "INTEGER"},
		{Name: "division", Type: "TEXT"},
	}); err != nil {
		return err
	}
	fests, err := store.CollectRows(context.Background(), db, `
select distinct fest_id from participants where assembled = 1 and head_team_id is null`, nil,
		func(rows *sql.Rows) (int64, error) {
			var id int64
			return id, rows.Scan(&id)
		})
	if err != nil {
		return err
	}
	for _, festID := range fests {
		derived, err := roster.DerivedHeadTeams(context.Background(), db, festID)
		if err != nil {
			return err
		}
		for participantID, teamID := range derived {
			if _, err := db.Exec(`update participants set head_team_id = ? where id = ? and head_team_id is null`, teamID, participantID); err != nil {
				return err
			}
		}
	}
	return nil
}

// usernamesUniqueIgnoringCase makes the database refuse a username that differs
// from an existing one only by case. Prod had two such pairs. v31 merged the
// Disamone pair, and here oleg (Telegram @ohhhleeeeg) takes his Telegram handle
// as his username, which he chose himself, so Oleg (@osmiheev) keeps "Oleg".
// Any other pair left in a database stops the migration and is named, because
// the index cannot be built over it.
func usernamesUniqueIgnoringCase(db *sql.DB) error {
	if _, err := db.Exec(`
update users set username = 'ohhhleeeeg'
where username = 'oleg' and telegram_username = 'ohhhleeeeg'
  and exists(select 1 from users o where o.username = 'Oleg')
  and not exists(select 1 from users o where o.username = 'ohhhleeeeg' collate nocase)`); err != nil {
		return err
	}
	var clashes sql.NullString
	if err := db.QueryRow(`
select group_concat(names, '; ') from (
  select group_concat(username, ', ') as names from users
  where username is not null group by lower(username) having count(*) > 1)`).Scan(&clashes); err != nil {
		return err
	}
	if clashes.Valid {
		return fmt.Errorf("usernames that differ only by case must be renamed first: %s", clashes.String)
	}
	_, err := db.Exec(`create unique index if not exists users_username_nocase on users(username collate nocase)`)
	return err
}

// mergeDisamoneAccounts folds the admin-made password account "disamone" into
// "Disamone", the Telegram account the same person signed up with later and
// actually uses. Her fest roles and anything else that names the old account
// move over, and so does the password if the kept account has none. Logins
// ignore case now, so either spelling finds her. On a database without both
// accounts (a fresh one, a fixture) this does nothing.
func mergeDisamoneAccounts(db *sql.DB) error {
	var fromID, toID sql.NullInt64
	if err := db.QueryRow(`
select (select id from users where username = 'disamone' and telegram_user_id is null),
       (select id from users where username = 'Disamone' and telegram_user_id is not null)`).Scan(&fromID, &toID); err != nil {
		return err
	}
	if !fromID.Valid || !toID.Valid {
		return nil
	}
	from, to := fromID.Int64, toID.Int64
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{
		`insert or ignore into fest_organizers(fest_id, user_id, role, added_at)
		 select fest_id, ?2, role, added_at from fest_organizers where user_id = ?1`,
		`delete from fest_organizers where user_id = ?1`,
		`update fests set created_by = ?2 where created_by = ?1`,
		`update invites set created_by = ?2 where created_by = ?1`,
		`update invites set used_by = ?2 where used_by = ?1`,
		`update telegram_login_codes set user_id = ?2 where user_id = ?1`,
		`update journal set actor_user_id = ?2 where actor_user_id = ?1`,
		`update users set password_hash = (select password_hash from users where id = ?1),
		                  password_salt = (select password_salt from users where id = ?1)
		 where id = ?2 and password_hash is null`,
		`delete from users where id = ?1`,
	} {
		if _, err := tx.Exec(q, from, to); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func migrateDB(db *sql.DB) error { return schema.Apply(db, migrations) }

// roomsAndVenueMaps is v66. Each fest's titled venues become its rooms (two
// titles v66RoomKey holds equal are one room), and each game gets a map line
// for every venue number its scheme deals or its bouts sit at: the room of
// the game's own title for that venue when it gave one, else the venue's, and
// the game's own hosts, else the venue's. Hidden rows and game-only venues
// fold into the same lines. Each bout takes the number it sat at, or the one
// its scheme deals it.
func roomsAndVenueMaps(db *sql.DB) error {
	ctx := context.Background()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	overrides, err := store.CollectRows(ctx, tx, `select game_id, venue_id, title, hosts from game_venues`, nil,
		func(rows *sql.Rows) (legacyOverride, error) {
			var o legacyOverride
			return o, rows.Scan(&o.game, &o.venue, &o.title, &o.hosts)
		})
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
alter table venues rename to legacy_venues;
drop table game_venues;
create table rooms(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  title text not null,
  position integer not null,
  created_at text not null,
  updated_at text not null
);
create index rooms_fest_idx on rooms(fest_id);
create table game_venues(
  game_id integer not null references games(id) on delete cascade,
  number integer not null,
  room_id integer references rooms(id),
  hosts text not null default '',
  updated_at text not null,
  primary key(game_id, number)
);
create index game_venues_room_idx on game_venues(room_id);
alter table matches add column venue integer;
alter table matches add column hosts text not null default '';
update matches set venue = (select number from legacy_venues v where v.id = matches.venue_id) where venue_id is not null;
`); err != nil {
		return err
	}
	fests, err := store.CollectRows(ctx, tx, `select id from fests order by id`, nil, func(rows *sql.Rows) (int64, error) {
		var id int64
		return id, rows.Scan(&id)
	})
	if err != nil {
		return err
	}
	for _, festID := range fests {
		if err := festRoomsAndMapsTx(ctx, tx, festID, overrides); err != nil {
			return fmt.Errorf("fest %d: %w", festID, err)
		}
	}
	return tx.Commit()
}

// legacyOverride is a row of the old per-game venue overrides.
type legacyOverride struct {
	game, venue  int64
	title, hosts sql.NullString
}

// legacyVenue is a row of the old fest-wide venues table.
type legacyVenue struct {
	id, game     int64
	number       int
	title, hosts string
}

func festRoomsAndMapsTx(ctx context.Context, tx *sql.Tx, festID int64, overrides []legacyOverride) error {
	venues, err := store.CollectRows(ctx, tx, `
select id, coalesce(game_id, 0), number, trim(title), trim(hosts) from legacy_venues where fest_id = ?
order by game_id is not null, number`, []any{festID}, func(rows *sql.Rows) (legacyVenue, error) {
		var v legacyVenue
		return v, rows.Scan(&v.id, &v.game, &v.number, &v.title, &v.hosts)
	})
	if err != nil {
		return err
	}
	index := roomIndex{festID: festID, ids: map[string]int64{}}
	for _, v := range venues {
		if _, err := index.room(ctx, tx, v.title); err != nil {
			return err
		}
	}
	type game struct {
		id     int64
		scheme string
	}
	festGames, err := store.CollectRows(ctx, tx, `select id, coalesce(scheme_json, '') from games where fest_id = ?`, []any{festID},
		func(rows *sql.Rows) (game, error) {
			var g game
			return g, rows.Scan(&g.id, &g.scheme)
		})
	if err != nil {
		return err
	}
	for _, g := range festGames {
		if err := seatDealtBoutsTx(ctx, tx, g.id, g.scheme); err != nil {
			return err
		}
		if err := gameVenueMapTx(ctx, tx, g.id, venues, overrides, &index); err != nil {
			return err
		}
	}
	return nil
}

// roomIndex is a fest's rooms by v66RoomKey, made the first time a title
// names one.
type roomIndex struct {
	festID int64
	ids    map[string]int64
}

func (x *roomIndex) room(ctx context.Context, tx *sql.Tx, title string) (sql.NullInt64, error) {
	title = strings.TrimSpace(title)
	if title == "" {
		return sql.NullInt64{}, nil
	}
	id, ok := x.ids[v66RoomKey(title)]
	if !ok {
		now := util.UtcNow()
		var err error
		if id, err = store.InsertReturningID(ctx, tx, `
insert into rooms(fest_id, title, position, created_at, updated_at)
values(?, ?, (select coalesce(max(position), 0) + 1 from rooms where fest_id = ?), ?, ?)`, x.festID, title, x.festID, now, now); err != nil {
			return sql.NullInt64{}, err
		}
		x.ids[v66RoomKey(title)] = id
	}
	return sql.NullInt64{Int64: id, Valid: true}, nil
}

// v66RoomKey is how v66 compares two room titles: case and spacing aside,
// and the letter yo read as ye. It is v66's own, so the migration stays what
// it was when it ran.
func v66RoomKey(title string) string {
	key := strings.ToLower(strings.Join(strings.Fields(title), " "))
	return strings.ReplaceAll(key, "\u0451", "\u0435")
}

// v66GameNumbers are the venue numbers v66 maps for a game: those its
// scheme's bouts are dealt and those its bouts sit at, in order. It is v66's
// own, so the migration stays what it was when it ran.
func v66GameNumbers(ctx context.Context, tx *sql.Tx, gameID int64) ([]int, error) {
	var schemeJSON string
	if err := tx.QueryRowContext(ctx, `select coalesce(scheme_json, '') from games where id = ?`, gameID).Scan(&schemeJSON); err != nil {
		return nil, err
	}
	var scheme struct {
		Stages []struct {
			Matches []struct {
				Venue int `json:"venue"`
			} `json:"matches"`
		} `json:"stages"`
	}
	var numbers []int
	if json.Unmarshal([]byte(schemeJSON), &scheme) == nil {
		for _, stage := range scheme.Stages {
			for _, match := range stage.Matches {
				if match.Venue > 0 && !slices.Contains(numbers, match.Venue) {
					numbers = append(numbers, match.Venue)
				}
			}
		}
	}
	seated, err := store.CollectRows(ctx, tx, `select distinct venue from matches where game_id = ? and venue is not null`, []any{gameID},
		func(rows *sql.Rows) (int, error) {
			var n int
			return n, rows.Scan(&n)
		})
	if err != nil {
		return nil, err
	}
	for _, n := range seated {
		if n > 0 && !slices.Contains(numbers, n) {
			numbers = append(numbers, n)
		}
	}
	slices.Sort(numbers)
	return numbers, nil
}

// gameVenueMapTx writes a game's map line for each of its venues that had a
// room or hosts.
func gameVenueMapTx(ctx context.Context, tx *sql.Tx, gameID int64, venues []legacyVenue, overrides []legacyOverride, index *roomIndex) error {
	numbers, err := v66GameNumbers(ctx, tx, gameID)
	if err != nil {
		return err
	}
	now := util.UtcNow()
	for _, n := range numbers {
		v, ok := legacyVenueOf(venues, gameID, n)
		if !ok {
			continue
		}
		title, hosts := legacyLine(v, gameID, overrides)
		roomID, err := index.room(ctx, tx, title)
		if err != nil {
			return err
		}
		if !roomID.Valid && hosts == "" {
			continue
		}
		if _, err := tx.ExecContext(ctx, `insert into game_venues(game_id, number, room_id, hosts, updated_at) values(?, ?, ?, ?, ?)`,
			gameID, n, roomID, hosts, now); err != nil {
			return err
		}
	}
	return nil
}

// legacyLine is the room title and hosts a game showed at an old venue: its
// own title and hosts where it gave them, else the venue's.
func legacyLine(v legacyVenue, gameID int64, overrides []legacyOverride) (string, string) {
	title, hosts := v.title, v.hosts
	for _, o := range overrides {
		if o.game != gameID || o.venue != v.id {
			continue
		}
		if strings.TrimSpace(o.title.String) != "" {
			title = o.title.String
		}
		if o.hosts.Valid {
			hosts = strings.TrimSpace(o.hosts.String)
		}
	}
	return title, hosts
}

// legacyVenueOf is the old venue a game's number n meant: the game's own
// venue of that number, else the fest's.
func legacyVenueOf(venues []legacyVenue, gameID int64, n int) (legacyVenue, bool) {
	for _, v := range venues {
		if v.game == gameID && v.number == n {
			return v, true
		}
	}
	for _, v := range venues {
		if v.game == 0 && v.number == n {
			return v, true
		}
	}
	return legacyVenue{}, false
}

// seatDealtBoutsTx gives every bout of a game that sat at no venue the number
// its scheme deals it.
func seatDealtBoutsTx(ctx context.Context, tx *sql.Tx, gameID int64, schemeJSON string) error {
	var scheme struct {
		Stages []struct {
			Matches []struct {
				Code  string `json:"code"`
				Venue int    `json:"venue"`
			} `json:"matches"`
		} `json:"stages"`
	}
	if json.Unmarshal([]byte(schemeJSON), &scheme) != nil {
		return nil
	}
	for _, stage := range scheme.Stages {
		for _, m := range stage.Matches {
			if m.Venue <= 0 || m.Code == "" {
				continue
			}
			if _, err := tx.ExecContext(ctx, `update matches set venue = ? where game_id = ? and code = ? and venue is null`, m.Venue, gameID, m.Code); err != nil {
				return err
			}
		}
	}
	return nil
}

func settleFlatGamesBackfill(db *sql.DB) error {
	if _, err := db.Exec(`update stages set kind = 'flat' where code = 'main' and kind = 'matches'`); err != nil {
		return err
	}
	type flat struct{ festID, gameID int64 }
	games, err := store.CollectRows(context.Background(), db, `
select g.fest_id, g.id from games g join matches m on m.game_id = g.id and m.code = 'main' order by g.id`, nil,
		func(rows *sql.Rows) (flat, error) {
			var f flat
			err := rows.Scan(&f.festID, &f.gameID)
			return f, err
		})
	if err != nil {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, f := range games {
		err := flatgame.SettleTx(context.Background(), tx, f.festID, f.gameID)
		if errors.Is(err, flatgame.ErrNotFlat) {
			continue
		}
		if err != nil {
			return fmt.Errorf("game %d: %w", f.gameID, err)
		}
	}
	return tx.Commit()
}

// pastedKindsBackfill gives a pasted scheme's stages the Kind their JSON
// declares; the importer used to drop it, leaving them «matches».
func pastedKindsBackfill(db *sql.DB) error {
	rows, err := db.Query(`select id, coalesce(scheme_json, '{}') from games where coalesce(scheme_dsl, '') = ''`)
	if err != nil {
		return err
	}
	type kind struct {
		gameID int64
		code   string
		kind   string
	}
	var kinds []kind
	for rows.Next() {
		var gameID int64
		var schemeJSON string
		if err := rows.Scan(&gameID, &schemeJSON); err != nil {
			rows.Close()
			return err
		}
		var scheme store.FestScheme
		if err := json.Unmarshal([]byte(schemeJSON), &scheme); err != nil {
			continue
		}
		for _, stage := range scheme.Stages {
			if stage.Kind != "" {
				kinds = append(kinds, kind{gameID, stage.Code, stage.Kind})
			}
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, k := range kinds {
		if _, err := db.Exec(`update stages set kind = ? where game_id = ? and code = ? and kind <> ?`, k.kind, k.gameID, k.code, k.kind); err != nil {
			return err
		}
	}
	return nil
}

// dealLettersBackfill deals every game's letterless Matches their letters
// the way the browser used to: A.. in stage order then match order, skipping
// a Match whose title does not match boutTitle.
func dealLettersBackfill(db *sql.DB) error {
	rows, err := db.Query(`
select m.id, m.game_id, m.title from matches m join stages s on s.id = m.stage_id
where not exists (select 1 from matches x where x.game_id = m.game_id and x.letter <> '')
order by m.game_id, s.position, s.id, m.position, m.id`)
	if err != nil {
		return err
	}
	type bout struct {
		id, gameID int64
		title      string
	}
	var bouts []bout
	for rows.Next() {
		var b bout
		if err := rows.Scan(&b.id, &b.gameID, &b.title); err != nil {
			rows.Close()
			return err
		}
		bouts = append(bouts, b)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	var game int64 = -1
	dealt := 0
	for _, b := range bouts {
		if b.gameID != game {
			game, dealt = b.gameID, 0
		}
		if !boutTitle.MatchString(b.title) {
			continue
		}
		if _, err := tx.Exec(`update matches set letter = ? where id = ?`, schemedsl.BoutLetter(dealt), b.id); err != nil {
			tx.Rollback()
			return err
		}
		dealt++
	}
	return tx.Commit()
}

var boutTitle = regexp.MustCompile(`Бой\s+\d+`)

// rankPodsBackfill retags every pod stage as Kind «de» and lets the resolver
// write its table, one game at a time.
func rankPodsBackfill(db *sql.DB) error {
	rows, err := db.Query(`select distinct game_id from stages where kind = 'matches' and group_code <> ''`)
	if err != nil {
		return err
	}
	var gameIDs []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		gameIDs = append(gameIDs, id)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, gameID := range gameIDs {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`update stages set kind = 'de' where game_id = ? and kind = 'matches' and group_code <> ''`, gameID); err != nil {
			tx.Rollback()
			return err
		}
		if _, err := resolver.ResolveGameSlotsTx(context.Background(), tx, gameID); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

// backfillEKParticipantNumbers gives existing EK `teams` rows a number, matched to
// fest_teams by name, so re-seeding finds them by identity instead of creating
// duplicates. Best-effort and conflict-free: ambiguous (duplicate) names are
// skipped, and a number already claimed by another teams row in the fest is not
// reused — those rows stay null (the unresolvable legacy ambiguity this whole
// change exists to prevent going forward). Gated by the caller to run once.
func backfillEKParticipantNumbers(db *sql.DB) error {
	festRows, err := db.Query(`select distinct fest_id from participants where number is null`)
	if err != nil {
		return err
	}
	var festIDs []int64
	for festRows.Next() {
		var id int64
		if err := festRows.Scan(&id); err != nil {
			festRows.Close()
			return err
		}
		festIDs = append(festIDs, id)
	}
	if err := festRows.Err(); err != nil {
		festRows.Close()
		return err
	}
	festRows.Close()

	for _, festID := range festIDs {
		// fest_teams name -> number, dropping ambiguous duplicate names.
		numByName := map[string]int64{}
		ambiguous := map[string]bool{}
		ftRows, err := db.Query(`select name, number from fest_teams where fest_id = ? and deleted = 0 and number is not null`, festID)
		if err != nil {
			return err
		}
		for ftRows.Next() {
			var name string
			var number int64
			if err := ftRows.Scan(&name, &number); err != nil {
				ftRows.Close()
				return err
			}
			key := roster.SeedTeamNameKey(name)
			if _, seen := numByName[key]; seen {
				ambiguous[key] = true
			} else {
				numByName[key] = number
			}
		}
		if err := ftRows.Err(); err != nil {
			ftRows.Close()
			return err
		}
		ftRows.Close()
		for key := range ambiguous {
			delete(numByName, key)
		}

		// Numbers already claimed by teams rows in this fest.
		claimed := map[int64]bool{}
		clRows, err := db.Query(`select number from participants where fest_id = ? and number is not null`, festID)
		if err != nil {
			return err
		}
		for clRows.Next() {
			var n int64
			if err := clRows.Scan(&n); err != nil {
				clRows.Close()
				return err
			}
			claimed[n] = true
		}
		if err := clRows.Err(); err != nil {
			clRows.Close()
			return err
		}
		clRows.Close()

		teamRows, err := db.Query(`select id, name from participants where fest_id = ? and number is null order by id`, festID)
		if err != nil {
			return err
		}
		type pending struct {
			id  int64
			num int64
		}
		var assigns []pending
		for teamRows.Next() {
			var id int64
			var name string
			if err := teamRows.Scan(&id, &name); err != nil {
				teamRows.Close()
				return err
			}
			num, ok := numByName[roster.SeedTeamNameKey(name)]
			if ok && !claimed[num] {
				claimed[num] = true
				assigns = append(assigns, pending{id: id, num: num})
			}
		}
		if err := teamRows.Err(); err != nil {
			teamRows.Close()
			return err
		}
		teamRows.Close()
		for _, a := range assigns {
			if _, err := db.Exec(`update participants set number = ? where id = ?`, a.num, a.id); err != nil {
				return err
			}
		}
	}
	return nil
}

// backfillFestTeamNumbers assigns a number to every active (non-deleted)
// fest_team that lacks one, per fest, continuing past the largest number ever
// used in that fest (soft-deleted rows included, so a returning team can't
// collide). Deterministic order (position, id) matches the import/auto-assign
// ordering. Idempotent and a no-op once every active team is numbered; the
// caller gates it on the v13 version row so a later host "clear numbers" is not
// silently undone on the next startup.
func backfillFestTeamNumbers(db *sql.DB) error {
	rows, err := db.Query(`select distinct fest_id from fest_teams where deleted = 0 and number is null`)
	if err != nil {
		return err
	}
	var festIDs []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		festIDs = append(festIDs, id)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, festID := range festIDs {
		var maxNum sql.NullInt64
		if err := db.QueryRow(`select max(number) from fest_teams where fest_id = ?`, festID).Scan(&maxNum); err != nil {
			return err
		}
		next := maxNum.Int64 + 1 // NullInt64 zero value is 0, so this is 1 when no numbers exist
		idRows, err := db.Query(`select id from fest_teams where fest_id = ? and deleted = 0 and number is null order by position, id`, festID)
		if err != nil {
			return err
		}
		var ids []int64
		for idRows.Next() {
			var id int64
			if err := idRows.Scan(&id); err != nil {
				idRows.Close()
				return err
			}
			ids = append(ids, id)
		}
		if err := idRows.Err(); err != nil {
			idRows.Close()
			return err
		}
		idRows.Close()
		for _, id := range ids {
			if _, err := db.Exec(`update fest_teams set number = ? where id = ?`, next, id); err != nil {
				return err
			}
			next++
		}
	}
	return nil
}

// relaxFestSlugNotNull rebuilds the fests table so slug is nullable. The
// original create-table set slug to NOT NULL UNIQUE; we want slug to be
// optional — set only when the user picks one. SQLite can't ALTER a column's
// nullability, so we copy the table.
func relaxFestSlugNotNull(db *sql.DB) error {
	var notNull int
	if err := db.QueryRow(`select "notnull" from pragma_table_info('fests') where name = 'slug'`).Scan(&notNull); err != nil {
		return err
	}
	if notNull == 0 {
		return nil
	}
	ctx := context.Background()
	if _, err := db.Exec(`PRAGMA foreign_keys = OFF`); err != nil {
		return err
	}
	fkOff := true
	defer func() {
		if fkOff {
			_, _ = db.Exec(`PRAGMA foreign_keys = ON`)
		}
	}()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// legacy_alter_table = ON keeps RENAME TO from rewriting fest_id FK
	// references in other tables — we'll point them back at the new fests
	// table just by creating one with the original name.
	if _, err := tx.ExecContext(ctx, `PRAGMA legacy_alter_table = ON`); err != nil {
		return err
	}
	legacyOn := true
	defer func() {
		if legacyOn {
			_, _ = tx.ExecContext(ctx, `PRAGMA legacy_alter_table = OFF`)
		}
	}()
	if _, err := tx.ExecContext(ctx, `alter table fests rename to fests_slug_migration_old`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
create table fests(
  id integer primary key,
  slug text unique,
  title text not null,
  description text not null default '',
  rating_id integer,
  created_by integer references users(id),
  revision integer not null default 1,
  created_at text not null,
  updated_at text not null,
  start_date text,
  end_date text,
  is_public integer not null default 0
)`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
insert into fests(id, slug, title, description, rating_id, created_by, revision, created_at, updated_at, start_date, end_date, is_public)
select id, slug, title, description, rating_id, created_by, revision, created_at, updated_at, start_date, end_date, is_public
from fests_slug_migration_old`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `drop table fests_slug_migration_old`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `PRAGMA legacy_alter_table = OFF`); err != nil {
		return err
	}
	legacyOn = false
	if err := tx.Commit(); err != nil {
		return err
	}
	if _, err := db.Exec(`PRAGMA foreign_keys = ON`); err != nil {
		return err
	}
	fkOff = false
	return verifyForeignKeys(db)
}

func migrateLegacyFestSchema(db *sql.DB) error {
	ctx := context.Background()
	hasLegacy, err := sqliteTableExists(ctx, db, "tournaments")
	if err != nil || !hasLegacy {
		return err
	}
	hasFests, err := sqliteTableExists(ctx, db, "fests")
	if err != nil {
		return err
	}
	if hasFests {
		return errors.New("cannot migrate legacy fest schema: both tournaments and fests tables exist")
	}
	if _, err := db.Exec(`PRAGMA foreign_keys = OFF`); err != nil {
		return err
	}
	foreignKeysOff := true
	defer func() {
		if foreignKeysOff {
			_, _ = db.Exec(`PRAGMA foreign_keys = ON`)
		}
	}()

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, `drop trigger if exists tournament_team_players_max_9`); err != nil {
		return err
	}
	tableRenames := []struct {
		Old string
		New string
	}{
		{"tournaments", "fests"},
		{"tournament_organizers", "fest_organizers"},
		{"tournament_teams", "fest_teams"},
		{"tournament_players", "fest_players"},
		{"tournament_team_players", "fest_team_players"},
	}
	for _, rename := range tableRenames {
		if err := renameTableIfExists(ctx, tx, rename.Old, rename.New); err != nil {
			return err
		}
	}
	for _, table := range []string{
		"fest_organizers",
		"fest_teams",
		"fest_players",
		"teams",
		"players",
		"games",
		"venues",
		"stages",
		"matches",
		"events",
	} {
		if err := renameColumnIfExists(ctx, tx, table, "tournament_id", "fest_id"); err != nil {
			return err
		}
	}
	if err := rebuildLegacyGamesTable(ctx, tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if _, err := db.Exec(`PRAGMA foreign_keys = ON`); err != nil {
		return err
	}
	foreignKeysOff = false
	return verifyForeignKeys(db)
}

func renameTableIfExists(ctx context.Context, tx *sql.Tx, oldName, newName string) error {
	oldExists, err := sqliteTableExists(ctx, tx, oldName)
	if err != nil || !oldExists {
		return err
	}
	newExists, err := sqliteTableExists(ctx, tx, newName)
	if err != nil {
		return err
	}
	if newExists {
		return fmt.Errorf("cannot rename %s to %s: target table exists", oldName, newName)
	}
	_, err = tx.ExecContext(ctx, fmt.Sprintf("alter table %s rename to %s", oldName, newName))
	return err
}

func renameColumnIfExists(ctx context.Context, tx *sql.Tx, table, oldName, newName string) error {
	tableExists, err := sqliteTableExists(ctx, tx, table)
	if err != nil || !tableExists {
		return err
	}
	oldExists, err := sqliteColumnExists(ctx, tx, table, oldName)
	if err != nil || !oldExists {
		return err
	}
	newExists, err := sqliteColumnExists(ctx, tx, table, newName)
	if err != nil {
		return err
	}
	if newExists {
		return fmt.Errorf("cannot rename %s.%s to %s: target column exists", table, oldName, newName)
	}
	_, err = tx.ExecContext(ctx, fmt.Sprintf("alter table %s rename column %s to %s", table, oldName, newName))
	return err
}

func rebuildLegacyGamesTable(ctx context.Context, tx *sql.Tx) error {
	exists, err := sqliteTableExists(ctx, tx, "games")
	if err != nil || !exists {
		return err
	}
	hasStateJSON, err := sqliteColumnExists(ctx, tx, "games", "state_json")
	if err != nil {
		return err
	}
	stateJSONExpr := "'{}'"
	if hasStateJSON {
		stateJSONExpr = "coalesce(state_json, '{}')"
	}
	if _, err := tx.ExecContext(ctx, `PRAGMA legacy_alter_table = ON`); err != nil {
		return err
	}
	legacyAlterTableOn := true
	defer func() {
		if legacyAlterTableOn {
			_, _ = tx.ExecContext(ctx, `PRAGMA legacy_alter_table = OFF`)
		}
	}()
	if _, err := tx.ExecContext(ctx, `alter table games rename to games_fest_migration_old`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
create table games(
  id integer primary key,
  fest_id integer not null references fests(id) on delete cascade,
  code text not null,
  title text not null,
  game_type text not null,
  position integer not null,
  scheme_id integer references schemes(id),
  scheme_json text not null default '{}',
  state_json text not null default '{}',
  status text not null default 'pending',
  team_list_source text not null default 'fest' check (team_list_source in ('fest','game')),
  roster_source text not null default 'fest' check (roster_source in ('fest','game')),
  revision integer not null default 1,
  created_at text not null,
  updated_at text not null,
  unique(fest_id, code)
)`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, fmt.Sprintf(`
insert into games(id, fest_id, code, title, game_type, position, scheme_id, scheme_json, state_json, status, team_list_source, roster_source, revision, created_at, updated_at)
select id, fest_id, code, title, game_type, position, scheme_id, scheme_json, %s, status,
       case team_list_source when 'tournament' then 'fest' else team_list_source end,
       case roster_source when 'tournament' then 'fest' else roster_source end,
       revision, created_at, updated_at
from games_fest_migration_old`, stateJSONExpr)); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `drop table games_fest_migration_old`); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `PRAGMA legacy_alter_table = OFF`); err != nil {
		return err
	}
	legacyAlterTableOn = false
	return nil
}

func sqliteTableExists(ctx context.Context, q store.Queryer, name string) (bool, error) {
	var count int
	if err := q.QueryRowContext(ctx, `select count(*) from sqlite_master where type = 'table' and name = ?`, name).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func sqliteColumnExists(ctx context.Context, q store.Queryer, table, column string) (bool, error) {
	rows, err := q.QueryContext(ctx, `select name from pragma_table_info(?)`, table)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return false, err
		}
		if name == column {
			return true, nil
		}
	}
	return false, rows.Err()
}

func verifyForeignKeys(db *sql.DB) error {
	rows, err := db.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		var table string
		var rowID, parent, fkID any
		if err := rows.Scan(&table, &rowID, &parent, &fkID); err != nil {
			return err
		}
		return fmt.Errorf("foreign key check failed after legacy fest migration: table=%s rowid=%v parent=%v fkid=%v", table, rowID, parent, fkID)
	}
	return rows.Err()
}
