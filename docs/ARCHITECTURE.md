# System Architecture (mpv-rpc)

This document details the design, data flow, and directory structure of the **mpv-rpc** project. It serves as the developer and AI agent guide to understanding how all components integrate.

---

## 1. System Overview

**mpv-rpc** is a local application written in TypeScript that monitors active video playback in **MPV**, resolves metadata for anime, movies, and TV series, updates Discord Rich Presence, and optionally synchronizes watch progress with MyAnimeList, Trakt.tv, Simkl, and Stremio.

The repository consists of two workspaces:
1. **Node Daemon (Core & RPC)**: Connects to MPV via IPC, parses filenames, routes metadata lookups, updates Discord Rich Presence, and coordinates watch syncs.
2. **Stremio Bridge (`stremio-mpv-bridge/`)**: A local HTTP server (default port `9632`) paired with a browser Userscript (`stremio-mpv.user.js`) that opens Stremio Web streams in MPV with playlist, profile-bound sync context, and Auto-Fetch support.

### High-Level Data Flow Diagram

```mermaid
graph TD
    %% Components
    Userscript[Userscript<br>stremio-mpv.user.js]
    StremioWeb[Stremio Web Client]
    Bridge[Stremio MPV Bridge Server<br>127.0.0.1:9632]
    MPV[MPV Media Player]
    Daemon[mpv-rpc Daemon]
    Discord[Discord RPC API]
    MAL[MyAnimeList API]
    Trakt[Trakt.tv API]
    Simkl[Simkl API]
    StremioAPI[Stremio Datastore API]
    AnimeProviders[Anime Metadata Providers<br>Jikan / AniList / Kitsu / TVDB]
    TMDb[TMDb API<br>Movies & Series]

    %% Relations and Flows
    StremioWeb -->|Injects UI, settings & stream context menu| Userscript
    Userscript -->|HTTP /play, /config, /playlist/*, /playback/*| Bridge
    Bridge -->|Spawns MPV & appends playlists via IPC| MPV
    Daemon -->|Monitors & seeks via IPC Socket/Named Pipe| MPV
    Daemon -->|Reads/Writes local caches| Cache[(Local Caches<br>.anime_cache/)]
    Daemon -->|Anime pipeline| AnimeProviders
    Daemon -->|Media pipeline| TMDb
    Daemon -->|Deduplicated Rich Presence| Discord
    Daemon -->|Anime progress| MAL
    Daemon -->|Scrobble| Trakt
    Daemon -->|Scrobble on stop| Simkl
    Daemon -->|Continue Watching, resume & history| StremioAPI
    Daemon -->|POST /auto-fetch| Bridge
```

---

## 2. Directory Structure of `src/`

The source files are organized into modules separating core logic, system integrations, metadata providers, and sync services:

```
src/
├── core/                               # Core intelligence and shared utilities
│   ├── anime.ts                        # Anime metadata resolution and provider fallbacks
│   ├── auto-fetch.ts                   # Next-episode auto-fetch trigger logic
│   ├── bridge-config-migration.ts      # Bridge config migrations and validation rules
│   ├── canonical-episode.ts            # Canonical episode position resolution
│   ├── config.ts                       # Dotenv configuration parser, loader, and live reload
│   ├── media.ts                        # Movie & non-anime series resolution (TMDb + cache)
│   ├── metadata-router.ts              # Routes playback between media (TMDb) and anime pipelines
│   ├── parser-ptt.ts                   # Native TypeScript release parser (@aiostreams/release-parser)
│   ├── parser.ts                       # Filename extraction pipeline (PTT → anime regex → regex)
│   ├── playbackIdentity.ts             # Canonical playback identity model
│   ├── title-tokens.ts                 # Title tokenization and matching helpers
│   └── userscript-config-sync.ts       # Shared config synchronization with the bridge
│
├── integrations/                       # Local IPC integration layers
│   ├── mpv.ts                          # MPV IPC client (playbackRevision vs fileRevision, seek)
│   └── discord.ts                      # Discord Rich Presence client with activity deduplication
│
├── metadata/                           # Fallback resolution helpers
├── providers/                          # External metadata APIs (Jikan, AniList, Kitsu, TVDB, TMDb)
├── mal-sync/                           # MyAnimeList progress updates and OAuth flow
├── trakt-sync/                         # Trakt.tv scrobbling and OAuth device flow
├── simkl-sync/                         # Simkl scrobbling (completion on stop) and OAuth V2 device flow
├── stremio-sync/                       # Stremio Continue Watching, remote resume, history & library creation
│   ├── api.ts                          # Stremio datastore HTTP client
│   ├── auth.ts                         # Profile-bound auth key storage (.config/.stremio_tokens.json)
│   ├── bitset.ts                       # Watched episode bitset encoding/realignment
│   ├── context.ts                      # Bridge playback context resolution
│   ├── history.ts                      # Watched history reconciliation and remote-change protection
│   ├── identity.ts                     # Canonical Stremio media/video ID verification
│   ├── library-creation.ts             # Optional creation of missing IMDb library records
│   ├── logging.ts                      # Dedicated Stremio sync/API file logging
│   ├── meta.ts                         # Catalog metadata verification (Cinemeta & addons)
│   ├── playback.ts                     # Remote resume state machine (never / ask / always)
│   ├── settings.ts                     # Effective Stremio preferences (bridge overrides + .env fallback)
│   └── sync.ts                         # Serial sync queue, progress writes, and shutdown flush
├── console/                            # Interactive REPL for overrides, reload, and resume choices
├── functions/                          # Shared TypeScript type declarations
└── index.ts                            # Core daemon initialization, CLI subcommands, and update loop
```

---

## 3. Daemon Execution Flow (`src/index.ts`)

Upon launch (`npm start`), the daemon initializes configuration, IPC, console, and sync modules, then runs the main polling loop (default every `1000 ms`, configurable via `UPDATE_INTERVAL`):

```mermaid
sequenceDiagram
    participant Daemon as Daemon (index.ts)
    participant Config as Config (.env)
    participant MPV as MPV Client (mpv.ts)
    participant REPL as REPL Console (repl.ts)
    participant Discord as Discord RPC (discord.ts)
    participant Sync as Sync Services

    Daemon->>Config: Load environment variables
    Daemon->>MPV: Initialize IPC socket connection
    Daemon->>REPL: Register interactive console
    Daemon->>Discord: Handshake with Discord Client

    loop Core Loop (UPDATE_INTERVAL, default 1000ms)
        Daemon->>MPV: Query playback state (path, time-pos, duration, pause, playlist)
        alt No active playback
            Daemon->>Discord: Clear Rich Presence (or show idle)
        else Active media playing
            Daemon->>Daemon: Parse filename (PTT → anime regex → regex)
            Daemon->>Daemon: Route metadata (TMDb media pipeline or anime providers + cache)
            Daemon->>Discord: Send Rich Presence only on meaningful change (>= 3s drift or text/asset change)
            Daemon->>Sync: Run Stremio resume/history/sync, MAL, Trakt, Simkl, and Auto-Fetch checks
        end
    end
```

### Key Runtime Behaviors
- **Discord Activity Deduplication (`src/integrations/discord.ts`)**: Caches the last sent payload and skips redundant `setActivity()` calls unless text, assets, activity type, or pause state change, or playback timestamps drift by at least `3` seconds (`TIMESTAMP_DRIFT_TOLERANCE_SECONDS = 3`). This prevents hitting Discord's external-asset rate limits and stops cover art flickering.
- **MPV Revision Tracking (`src/integrations/mpv.ts`)**: Separates `playbackRevision` (incremented on connect, start/end file, and any seek) from `fileRevision` (incremented only on connect and start/end file). This allows active Stremio `ask` resume offers to survive internal in-place MPV seeks triggered by audio/video filter scripts while still cancelling on genuine user seeks or file switches.

---

## 4. Stremio Bridge (`stremio-mpv-bridge/`)

The Stremio bridge lets Stremio Web open streams directly in MPV while passing verified playback context to `mpv-rpc`:

1. **Modular Userscript (`stremio-mpv-bridge/userscript/`)**: Authored as ES modules under `userscript/src/` plus `header.txt`, sharing pure logic in `stremio-mpv-bridge/shared/` (`stream-selection.js`, `playlist-selection.js`, `stremio-metadata.js`, `stremio-protocol.js`, `stremio-watched.js`) and bundled into the single-file `stremio-mpv-bridge/stremio-mpv.user.js` via `npm run build:userscript` (esbuild).
   - Injects the floating MPV button, settings modal (providers, playlist mode, Auto-Fetch mode, Resume from Stremio, Library Management, Direct Link, Clear legacy playback data), right-click **Play in MPV** stream context menu, stacked toast notifications, and centered `ask`-resume modal.
2. **Local HTTP Server (`stremio-mpv-bridge/server.js`)**: Listens on `127.0.0.1:9632` (configurable via `PORT`) and exposes:
   - `GET /health` — server status and configured `MPV_PATH`
   - `GET /diagnostics` — active session, versions, protocol, authorization state, and diagnostic ID
   - `POST /play` — spawns MPV with a temporary titled `.m3u` playlist and stores verified playback context
   - `POST /config` — persists userscript settings to `.config/.stremio-mpv-config.json`
   - `POST /auto-fetch` — resolves and appends upcoming episodes (in order or next unwatched) via MPV IPC `loadlist`
   - `POST /playlist/history` — queries active profile watched history for unwatched playlist selection
   - `POST /playback/profile`, `POST /playback/revoke-auth`, `POST /playback/clear-legacy-context` — profile binding, auth revocation on profile switch/sign-out, and legacy data cleanup
3. **MPV Process & IPC**: Launches MPV directly (`mpv.exe` by default on Windows so PID matching works over IPC) with `--autocreate-playlist=no` and `--osd-playlist-entry=title`, and talks to MPV over IPC to append Auto-Fetch playlists and verify the active player PID.

---

## 5. Metadata Resolution and Caching

`src/core/metadata-router.ts` routes each file between two separate pipelines:

1. **Media Pipeline (Movies & Non-Anime Series)**: `src/core/media.ts` + `src/providers/tmdb.ts`.
   - Used for Stremio `type=movie` items and non-anime filenames when `TMDB_API_KEY` is configured.
   - If TMDb finds nothing or flags the match as `animeLikely` (Animation + Japanese origin), playback falls back to the anime pipeline.
   - Persisted cache: `.anime_cache/media_cache.json` (24 hours for hits, 10 minutes for misses; episode titles kept in memory only).
2. **Anime Pipeline**: `src/core/anime.ts` + `src/providers/{jikan,anilist,kitsu,tvdb}.ts`.
   - Queries the configured `METADATA_PROVIDER` (default `jikan`) and falls back through remaining providers when metadata or episode titles are missing.
   - Persisted cache: `.anime_cache/anime_cache.json` (24 hours for hits, 10 minutes for misses; episode titles cached in memory for the current run).

> [!TIP]
> During development or when troubleshooting mismatch issues, clear `.anime_cache/anime_cache.json` or `.anime_cache/media_cache.json` (or run `reload all` in the console) to force a clean remote fetch.

---

## 6. Progress Synchronization

| Service | Driver Code | Activation Condition | Progress Action |
| :--- | :--- | :--- | :--- |
| **Discord RPC** | `src/integrations/discord.ts` | `DISCORD_RPC=true` | Deduplicated real-time Rich Presence (only resends on state/metadata change or >= 3s timestamp drift). |
| **MyAnimeList** | `src/mal-sync/sync.ts` | `MAL_SYNC=true` + active OAuth session + resolved anime `mal_id` | Marks episode as watched at `>= 90%` (`MAL_SYNC_THRESHOLD`). |
| **Trakt.tv** | `src/trakt-sync/sync.ts` | `TRAKT_SYNC=true` + authorized OAuth session | Play/pause/stop scrobbling; marks watched at `>= 81%` (`TRAKT_SYNC_THRESHOLD`). |
| **Simkl** | `src/simkl-sync/sync.ts` | `SIMKL_SYNC=true` + OAuth V2 device token | Independent scrobbling for anime, series, and movies; marks watched only on stop at `>= 80%` (`SIMKL_SYNC_THRESHOLD`, 50–100). |
| **Stremio Library** | `src/stremio-sync/` | `STREMIO_SYNC=true` + profile-bound bridge auth token | Periodic Continue Watching writes (default every `90s`, min `30s`), watched marking at `>= 85%` (`STREMIO_SYNC_THRESHOLD`), optional remote resume (`STREMIO_RESUME`), history reconciliation (`STREMIO_HISTORY`), missing IMDb library creation (`STREMIO_LIBRARY_CREATION`), and final flush on exit (up to 4s). |
