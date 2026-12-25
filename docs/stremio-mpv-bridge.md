# Stremio MPV Bridge

One file, bilingual, mirrored sections.

- [English](#english)
- [Português](#português)

---

<a id="english"></a>
## English

### Index

- [Overview](#en-overview)
- [Why use Bridge + MPV-RPC together](#en-why-bridge-rpc)
- [Architecture at a glance](#en-architecture)
- [Features (current)](#en-features)
- [Install / setup](#en-install)
- [Concurrent usage (single terminal recommended)](#en-concurrent)
- [Configuration](#en-configuration)
- [Stremio Sync (with MPV-RPC)](#en-stremio-sync)
- [Usage flows](#en-usage-flows)
- [Troubleshooting & diagnostics](#en-troubleshooting)
- [Contract (endpoints)](#en-contract)
- [FAQ + limitations](#en-faq)
- [Security / privacy note](#en-security)

---

<a id="en-overview"></a>
### Overview

**Stremio MPV Bridge** lets **Stremio Web** hand off playback to **MPV**.

It does this with two pieces:

1) a **browser userscript** that runs on `https://web.stremio.com/*`
2) a **local bridge server** (`stremio-mpv-bridge/server.js`) that receives a playlist, registers playback context, and spawns MPV

If you also run **MPV-RPC** (`npm start` in this repo), you get Discord Rich Presence, metadata, MAL/Trakt/Simkl sync, and full Stremio library sync (Continue Watching, remote resume, watched history reconciliation, and optional library creation) while the Bridge focuses on launching and managing Stremio Web playback in MPV.

<a id="en-why-bridge-rpc"></a>
### Why use Bridge + MPV-RPC together

The Bridge and the RPC app solve different parts of the workflow:

- **Bridge**: “From Stremio Web, open the selected stream in MPV (optionally as a playlist), bind the active profile, and append next episodes on demand.”
- **MPV-RPC (this repo’s main app)**: “While MPV is playing, read MPV state over IPC and drive integrations (Discord Rich Presence, metadata providers, MAL/Trakt/Simkl/Stremio sync, and Auto-Fetch triggers).”

Practical daily workflow (typical):

1) Start both services with a single command: `npm run start:all`
   (or run them separately: `npm start` + `npm run bridge`)
2) In Stremio Web, click the MPV button (or your shortcut) to open the episode or movie in MPV.

Benefits:

- You keep Stremio’s discovery/UI, but playback happens in MPV.
- MPV gets you advanced playback controls, audio/subtitle handling, and your existing MPV configuration.
- Auto-fetched series and anime episodes appear in the queue as `Series S04E10 - Episode title` (or just series/episode when the provider has no title). The bridge uses titled M3U entries and enables title display for its MPV sessions.
- Bridge sessions disable directory playlist auto-creation (`--autocreate-playlist=no`), so unrelated files in the temporary folder cannot join the playlist. This does not change your MPV configuration file.
- The Bridge stays local and focused; the RPC app remains the place for Rich Presence, metadata, and watch sync.

<a id="en-architecture"></a>
### Architecture at a glance

```
Stremio Web (browser)
  └─ userscript (stremio-mpv.user.js, bundled from userscript/src/)
       └─ HTTP to local bridge (127.0.0.1:9632)
            ├─ GET  /health, /diagnostics
            ├─ POST /play, /config, /auto-fetch
            └─ POST /playlist/history, /playback/*
                 └─ spawns MPV (MPV_PATH) with a temporary titled .m3u playlist
                    and uses MPV IPC for Auto-Fetch loadlist & Windows PID matching

Meanwhile (optional, but recommended):
MPV-RPC app (npm start)
  └─ connects to MPV IPC and drives Discord / metadata / MAL / Trakt / Simkl / Stremio sync
```

Key point: **the Bridge does not replace MPV-RPC**. It’s an “open in MPV” companion.

<a id="en-features"></a>
### Features (current)

Only features that exist in the current code/userscript are listed here.

- **Stremio Web integration** via modular userscript (`@match https://web.stremio.com/*`), built into `stremio-mpv-bridge/stremio-mpv.user.js`.
- **Floating MPV button** inside Stremio Web UI (opens the currently selected content in MPV) and **stacked toast notifications**.
- **Keyboard shortcut** (default: `v`, configurable in the userscript settings modal).
- **Playlist support**:
  - single item
  - batch mode (loads current + N next episodes; `extraEpisodes`, default `2`, range `1..25`)
  - “all” mode (attempt to load all remaining episodes)
  - Auto-Fetch & queue order modes: **Off**, **Next in order**, or **Next unwatched** (using the active profile's watched history)
- **Right-click stream menu**: right-click an HTTP(S) stream on an episode page and choose **Play in MPV** while keeping full episode context for sync, resume, and Auto-Fetch.
- **Direct Link (with optional episode link)**: open any arbitrary URL from **Advanced → Direct Link**, either standalone or bound to the currently selected Stremio episode.
- **Playback & sync preferences in the modal**: configure **Resume from Stremio**, **Library Management**, **Auto-Fetch Episodes**, and **Clear legacy playback data** directly in **MPV Bridge Settings**.
- **Centered on-page resume modal**: when `ask` resume is active with a linked profile, Stremio Web displays a centered dialog explaining the console choice.
- **Active profile binding**: verifies the active Stremio Web profile key and revokes playback authorization automatically if the profile switches or signs out.
- **Provider list + ordering** inside the settings modal (built-in + debrid + custom manifests).
  - Built-in providers include: Torrentio, Comet, MediaFusion, Sootio, AIOStreams
  - Debrid options include: Torbox, Real Debrid
  - Custom providers: paste an addon URL (the userscript can resolve a display name via `/manifest.json`)
- **Local server endpoints**: `GET /health`, `GET /diagnostics`, `POST /play`, `POST /config`, `POST /auto-fetch`, `POST /playlist/history`, `POST /playback/profile`, `POST /playback/revoke-auth`, `POST /playback/clear-legacy-context`.

Non-features (intentionally not claimed):

- The Bridge does not itself do Discord Rich Presence or MAL/Trakt/Simkl/Stremio scrobbling — that belongs in MPV-RPC.

<a id="en-install"></a>
### Install / setup

#### Prerequisites

- Node.js 22+ and npm
- MPV installed (set `MPV_PATH` if it is not on your system `PATH`)
- A userscript manager:
  - **Violentmonkey** (often easiest)
  - Tampermonkey also works

#### 1) Install dependencies (workspace root)

From the repository root:

```bash
npm install
```

#### 2) Start the Bridge server

From the repository root:

```bash
npm run bridge
```

By default it listens on:

- `http://localhost:9632`

#### 3) Install the userscript

Install this file in your userscript manager:

- `stremio-mpv-bridge/stremio-mpv.user.js`

Then open:

- https://web.stremio.com/

and confirm the script is enabled for that site.

> [!NOTE]
> The userscript’s default bridge URL is `http://localhost:9632`.
> If you change the server port (via `PORT`), update `CONFIG.SERVER_URL` in `stremio-mpv-bridge/userscript/src/constants.js`, run `npm run build:userscript`, and re-install the rebuilt `stremio-mpv.user.js`.

<a id="en-concurrent"></a>
### Concurrent usage (single terminal recommended)

#### Single terminal (recommended)

Use the `start:all` script to run both the RPC app and the bridge in one terminal with a single command:

```bash
npm run start:all
```

This launches both services directly with Node. The RPC app's interactive REPL (for commands like `status`, `episode-title`, `series-name`, `reload`, and numbered Stremio resume choices `1` / `2` / `3`) receives keyboard input, while the bridge server runs in the background.

> [!TIP]
> Commands typed into the terminal go to the RPC REPL by default. Use `help` to see available commands.

#### Two terminals (also supported)

Terminal A (MPV-RPC app):

```bash
npm start
```

Terminal B (Bridge server):

```bash
npm run bridge
```

<a id="en-configuration"></a>
### Configuration

#### Bridge server (environment variables)

The bridge server reads `.env` from the repository root (shared with `mpv-rpc`):

- `PORT` — server port (default: `9632`)
- `MPV_PATH` — path to your MPV executable. On Windows, bare `mpv` or `mpv.com` is automatically resolved to `mpv.exe` so the bridge can match the player PID over IPC; on Linux/macOS it defaults to `mpv` (resolved via `PATH`). Set `MPV_PATH` explicitly if MPV is not on your `PATH`.
- `MPV_IPC_PATH` — IPC path shared with `mpv-rpc` (Windows default: `\\.\pipe\mpv`; Linux/macOS default: `/tmp/mpv-socket`).

> [!TIP]
> The recommended way is to set `MPV_PATH` in the **`.env` file** at the project root (shared with the RPC app).
> Example `.env` entry:
> ```dotenv
> MPV_PATH=C:\Program Files\mpv\mpv.exe
> ```

Can also be passed via environment variable:

Windows (PowerShell):

```powershell
$env:MPV_PATH="C:\Program Files\mpv\mpv.exe"
npm run bridge
```

macOS / Linux (bash/zsh):

```bash
MPV_PATH=/usr/bin/mpv npm run bridge
```

#### Userscript settings (inside Stremio Web)

The userscript includes a settings modal (**MPV Bridge Settings**) that lets you adjust:

- Active providers (enable/disable, add custom provider URLs, reorder)
- Playlist / Stream Mode (`single`, `batch`, `all`) and extra episodes count (`1..25` in batch mode)
- Keyboard shortcut (default `v`)
- **Playback → Auto-Fetch Episodes**: choose **Off**, **Next in order** (default), or **Next unwatched**.
  - **Off** stops automatic additions near the end of the queue. **Stream Mode** still determines how many episodes initially load in order.
  - **Next unwatched** uses the active profile's watched history for upcoming entries in the initial playlist and Auto-Fetch. The episode you choose always opens first. The queue order preference takes effect on the next opening.
  - IMDb series use their Cinemeta catalog. For series and anime with addon-specific IDs, the bridge checks the metadata addons installed in the active Stremio profile over HTTPS. It uses the Stremio watched order and keeps the exact episode IDs, including Kitsu and MAL entries that use IMDb video IDs. If the catalog or watched history is ambiguous, unavailable, or inconsistent, the bridge falls back to queueing episodes in order.
- **Playback → Resume from Stremio**: choose **Never** (default), **Ask**, or **Always** (requires `STREMIO_SYNC=true` in the RPC `.env`).
- **Advanced → Library Management**: choose **Do not create** (default), **Continue Watching**, or **Add to Library** for missing IMDb titles.
- **Advanced → Direct Link**: open a custom stream URL standalone or linked to the selected Stremio episode.
- **Advanced → Clear legacy playback data**: remove old local title/Auto-Fetch associations saved by earlier versions without affecting active settings, credentials, or Stremio library progress.

#### Userscript bridge URL (port mismatch)

The bridge URL is defined as `CONFIG.SERVER_URL` (default: `http://localhost:9632`) in `stremio-mpv-bridge/userscript/src/constants.js`.

If your bridge is not on `9632`, edit `CONFIG.SERVER_URL` in `stremio-mpv-bridge/userscript/src/constants.js`, run `npm run build:userscript` to regenerate `stremio-mpv-bridge/stremio-mpv.user.js`, and re-install / re-save the script in your userscript manager.

<a id="en-stremio-sync"></a>
### Stremio Sync (with MPV-RPC)

Set `STREMIO_SYNC=true` in the RPC's `.env` to enable progress sync for the active profile. Choices made in **MPV Bridge Settings** (**Resume from Stremio** under **Playback**, and **Library Management** under **Advanced**) take effect on the next opening with sync enabled; the RPC falls back to its `.env` values when a bridge client sends no preference.

#### Remote resume (`STREMIO_RESUME`)

- `ask`: Stremio Web opens a centered dialog when starting MPV with a linked profile. When a saved position is available, the RPC console displays both positions as `HH:MM:SS` for 30 seconds. Type `1` to resume from Stremio, `2` to keep MPV playback, or `3` to start from the beginning, then press Enter. MPV keeps playing while you decide and stays where it is if you keep local playback or let the offer expire. Starting over applies to that opening; once enough progress accumulates to sync, it can replace the old position if the Stremio item still matches what was offered.
- `always`: automatically prefers a verified Stremio position on opening, including when MPV loaded a local watch-later position. Legacy `true` or `1` keeps an MPV position that has already advanced.
- `never` or `false`: disables the resume feature (default).

Resume applies to the selected item with a matching video ID and duration for the active profile. Playlist items opened by advancing the queue start normally. A manual seek, item change, or profile change invalidates a pending choice (internal in-place MPV seeks triggered by filter scripts do not cancel an active offer). If the remote read fails, MPV keeps playing from its local position. Movies require a bridge client that provides their Stremio context.

#### Watched history reconciliation (`STREMIO_HISTORY`)

Set `STREMIO_HISTORY=true` with `STREMIO_SYNC=true` to reconcile the active profile's history. The RPC reads the current library item at opening, on episode changes, and before preparing an update. If another client changes the video's saved position during the bridge session, MPV keeps playing locally and the RPC preserves the remote position until you reopen the title. Each watched mark uses the latest verified episode history, including any unmark observed during the session. Concurrent edits can still race the final read and write because the public Stremio client sends a whole item without an expected version ([Stremio datastore request](https://stremio.github.io/stremio-core/src/stremio_core/types/api/request.rs.html#626-672)).

Stremio Sync also reads the library before updating it and preserves the remote watched field when a catalog change prevents a reliable mapping.

#### Library creation (`STREMIO_LIBRARY_CREATION`)

`STREMIO_LIBRARY_CREATION` controls how Stremio Sync handles a title missing from the active profile:
- `off` (default): updates existing records only.
- `continue-watching`: creates a temporary record outside the saved library.
- `add-to-library`: adds the title to the saved library.

Creation requires useful playback progress through the bridge, a verified IMDb item, and matching Cinemeta metadata. Manually removed items are preserved.

#### Profile binding & shutdown flush

- **Profile binding**: Stremio Sync verifies that the auth key from the active Stremio Web profile belongs to the profile that opened the item. After updating the bridge and userscript, reopen the item to bind the profile. A monitored browser tab revokes its playback authorization when the profile changes or signs out. Local playback and Auto-Fetch can continue while library sync is unavailable.
- **Shutdown flush**: When `STREMIO_SYNC=true`, closing MPV or the RPC normally attempts a final update with the last valid playback position. When the RPC exits normally or receives a shutdown signal, it gives the Stremio queue up to four seconds to finish. If the network stalls, it cancels the active request and reports that the last update could not be confirmed.

<a id="en-usage-flows"></a>
### Usage flows

#### First-time setup flow

1) Run the bridge: `npm run bridge` (or `npm run start:all` to include MPV-RPC).
2) Install/enable the userscript in your browser.
3) Open Stremio Web.
4) Open the userscript settings (gear icon next to the MPV UI button).
5) (Optional) Add or reorder providers and configure playback preferences (Auto-Fetch, Resume, Library Management).
6) Pick a playlist mode:
   - **Single** for “just play this episode”
   - **Batch** for “play this episode + next N”
   - **All** for “try to enqueue everything remaining”
7) Click the MPV button (or press your shortcut) on an episode or movie.

#### Daily use flow

1) Start both services (recommended):
   ```bash
   npm run start:all
   ```
   (Or run them separately: `npm start` + `npm run bridge` in two terminals.)
2) Browse in Stremio Web and pick an episode or movie.
3) Click the MPV button (or press the shortcut).
4) MPV opens with a temporary `.m3u` playlist.

#### Opening a specific stream (right-click menu)

To open a specific HTTP(S) stream, right-click it on the episode page and choose **Play in MPV**. The bridge opens that stream as the first item and uses the selected episode for sync, resume, and Auto-Fetch.

#### Opening your own stream URL (Direct Link)

To use your own stream URL, select the episode in Stremio Web, open **Advanced → Direct Link**, paste the URL, and check **This link is the selected Stremio episode**. Click **Open** to play your URL using the verified episode and active profile. The opening has one playlist item and uses the configured preferences for Stremio sync, resume, and Auto-Fetch. Leave the option unchecked for standalone playback.

<a id="en-troubleshooting"></a>
### Troubleshooting & diagnostics

#### Diagnostics endpoint and logs

- For a title, episode, or sync mismatch, open `http://127.0.0.1:9632/diagnostics` while the item is open in MPV. The report gives the bridge and userscript versions, playback protocol, selected item IDs, authorization state, title source, and a diagnostic ID for matching logs.
- The RPC prints its own version on startup. With `DEBUG=true`, MPV-RPC writes details to `.anime_cache/stremio_sync_log.txt` and `.anime_cache/stremio_api_log.txt` using the same diagnostic ID.
- Use `SYNC_DRY_RUN=true` to preview the RPC's library updates and Auto-Fetch requests without sending them.
- When reporting compatibility issues, record the session ID, library item ID, video ID, userscript version, and the Stremio Web version from its About screen. Always keep tokens and signed stream URLs out of shared logs.

#### Clearing legacy playback data

To remove mismatched titles saved by an older bridge, start the bridge and select **MPV Bridge Settings → Advanced → Clear legacy playback data**. This clears old title and Auto-Fetch associations from the local config while preserving the active session, settings, credentials, and Stremio library progress. Reopen the affected episode to build fresh playback data.

#### Bridge not reachable (button does nothing / errors)

Checklist:

- Is the bridge running in a terminal? (`npm run bridge` or `npm run start:all`)
- Is the port correct? (default is `9632`)
- Does the health check work?
  - Open in your browser: `http://localhost:9632/health`
  - Expected: JSON with `status: "ok"`

If you changed `PORT`, also update `CONFIG.SERVER_URL` in `stremio-mpv-bridge/userscript/src/constants.js` and rebuild with `npm run build:userscript`.

#### MPV path issues (bridge runs, but MPV never opens)

Symptoms:

- Bridge prints an error on `POST /play`.
- No MPV window appears.

Fix:

- Set `MPV_PATH` to your MPV executable in `.env`.
  - Windows example: `C:\Program Files\mpv\mpv.exe`
  - Linux example: `/usr/bin/mpv`
  - If you use `flatpak`, you may need a wrapper command rather than a direct path.

#### Userscript inactive (no MPV button)

Checklist:

- Confirm your userscript manager is enabled.
- Confirm the script is enabled for `https://web.stremio.com/*`.
- Reload the page after enabling.

#### Port mismatch

Symptoms:

- Bridge health works on a non-default port, but the userscript still targets `9632`.

Fix:

- Either run the bridge on `9632` (default), or update `CONFIG.SERVER_URL` in `stremio-mpv-bridge/userscript/src/constants.js`, run `npm run build:userscript`, and re-install the script.

<a id="en-contract"></a>
### Contract (endpoints)

The Bridge server binds to `127.0.0.1` and exposes local endpoints only:

- `GET /health` — status check and configured `MPV_PATH`
- `GET /diagnostics` — active session versions, protocol, media IDs, authorization state, title source, and diagnostic ID
- `POST /play` — open one or more items in MPV and register their verified playback context
- `POST /config` — save userscript settings to `.config/.stremio-mpv-config.json`
- `POST /auto-fetch` — resolve and queue upcoming episodes for the active playback session via MPV IPC
- `POST /playlist/history` — query active profile watched history to support **Next unwatched** playlists
- `POST /playback/profile` — bind or update the active Stremio Web profile context
- `POST /playback/revoke-auth` — revoke playback sync authorization when a monitored tab signs out or switches profiles
- `POST /playback/clear-legacy-context` — clear legacy local title and Auto-Fetch associations

> [!IMPORTANT]
> Playback tracking and integrations (Discord, metadata providers, MAL/Trakt/Simkl/Stremio sync) live in the MPV-RPC app, not in this bridge.

<a id="en-faq"></a>
### FAQ + limitations

**Does the Bridge work without MPV-RPC?**

Yes. The Bridge can open MPV on its own. MPV-RPC is optional and provides Discord Rich Presence, metadata resolution, watch sync (MAL/Trakt/Simkl/Stremio), and Auto-Fetch triggers.

**Does the Bridge use MPV IPC?**

Yes, for targeted actions: appending Auto-Fetch episodes via `loadlist` and verifying the active MPV player PID on Windows. Continuous playback monitoring, Discord updates, and watch sync remain in MPV-RPC.

**Can I change the bridge URL from the UI?**

Not currently. The server URL is `CONFIG.SERVER_URL` in `stremio-mpv-bridge/userscript/src/constants.js` (rebuilt via `npm run build:userscript`).

**What does “playlist support” mean here?**

The userscript can send multiple URLs (current + next episodes, in order or next unwatched) and the bridge converts them into a titled `.m3u` file that MPV loads.

**Limitations to be aware of**

- The bridge is local-only (`127.0.0.1`) and intended for personal use.
- If MPV is not on your system `PATH`, set `MPV_PATH` in `.env`.
- If your port changes, rebuild the userscript with the matching `CONFIG.SERVER_URL`.

<a id="en-security"></a>
### Security / privacy note

- The bridge listens on `127.0.0.1` (`localhost`) and is designed to be used from your machine.
- The browser userscript sends stream URLs and profile context to your local bridge so it can spawn MPV and bind Stremio sync.
- Treat stream URLs and Stremio auth keys as sensitive: never paste signed stream URLs or tokens into public logs or issues.

---

<a id="português"></a>
## Português

### Índice

- [Descrição geral](#pt-descricao-geral)
- [Por que usar Bridge + MPV-RPC juntos](#pt-por-que-bridge-rpc)
- [Arquitetura em resumo](#pt-arquitetura)
- [Recursos (atuais)](#pt-recursos)
- [Instalação / configuração](#pt-instalacao)
- [Uso simultâneo (terminal único recomendado)](#pt-uso-simultaneo)
- [Configuração](#pt-configuracao)
- [Stremio Sync (com MPV-RPC)](#pt-stremio-sync)
- [Fluxos de uso](#pt-fluxos)
- [Solução de problemas e diagnóstico](#pt-troubleshooting)
- [Contrato (endpoints)](#pt-contrato)
- [FAQ + limitações](#pt-faq)
- [Nota rápida de segurança/privacidade](#pt-seguranca)

---

<a id="pt-descricao-geral"></a>
### Descrição geral

O **Stremio MPV Bridge** permite que o **Stremio Web** envie a reprodução para o **MPV**.

Ele funciona com duas partes:

1) um **userscript** que roda no navegador em `https://web.stremio.com/*`
2) um **servidor local (bridge)** (`stremio-mpv-bridge/server.js`) que recebe uma playlist, registra o contexto da reprodução e abre o MPV

Se você também rodar o **MPV-RPC** (`npm start` neste repositório), você ganha Discord Rich Presence, metadados, sincronização com MAL/Trakt/Simkl e sincronização completa da biblioteca do Stremio (Continue Watching, retomada remota, conciliação de histórico e criação opcional na biblioteca), enquanto o Bridge cuida de abrir e gerenciar a reprodução do Stremio Web no MPV.

<a id="pt-por-que-bridge-rpc"></a>
### Por que usar Bridge + MPV-RPC juntos

O Bridge e o app principal (MPV-RPC) resolvem partes diferentes do fluxo:

- **Bridge**: “No Stremio Web, abrir o stream selecionado no MPV (opcionalmente como playlist), vincular o perfil ativo e enfileirar próximos episódios sob demanda.”
- **MPV-RPC (app principal deste repo)**: “Enquanto o MPV toca, ler o estado do MPV via IPC e alimentar integrações (Discord Rich Presence, provedores de metadados, sync com MAL/Trakt/Simkl/Stremio e disparo de Auto-Fetch).”

Fluxo prático do dia a dia (comum):

1) Inicie ambos os serviços com um único comando: `npm run start:all`
   (ou separadamente: `npm start` + `npm run bridge`)
2) No Stremio Web, clique no botão do MPV (ou use o atalho) para abrir o episódio ou filme no MPV.

Benefícios:

- Você continua usando a UI do Stremio, mas a reprodução acontece no MPV.
- O MPV oferece controles avançados, melhor manuseio de áudio/legendas e sua configuração pessoal.
- Episódios de séries e anime adicionados pelo auto-fetch aparecem na fila como `Série S04E10 - Título do episódio` (ou só série/episódio quando o provedor não informa o título). O bridge usa entradas M3U com título e habilita a exibição de títulos nas sessões do MPV que abre.
- Sessões abertas pelo bridge desativam a criação automática de playlist da pasta (`--autocreate-playlist=no`), evitando arquivos soltos na pasta temporária. Isso não altera seu arquivo de configuração do MPV.
- O Bridge é propositalmente local e focado; o MPV-RPC é onde ficam Rich Presence, metadados e sincronização.

<a id="pt-arquitetura"></a>
### Arquitetura em resumo

```
Stremio Web (navegador)
  └─ userscript (stremio-mpv.user.js, gerado a partir de userscript/src/)
       └─ HTTP para o bridge local (127.0.0.1:9632)
            ├─ GET  /health, /diagnostics
            ├─ POST /play, /config, /auto-fetch
            └─ POST /playlist/history, /playback/*
                 └─ abre o MPV (MPV_PATH) com uma playlist .m3u temporária com títulos
                    e usa o IPC do MPV para loadlist no Auto-Fetch e confirmação de PID no Windows

Em paralelo (opcional, mas recomendado):
App MPV-RPC (npm start)
  └─ conecta no IPC do MPV e coordena Discord / metadados / sync MAL / Trakt / Simkl / Stremio
```

Ponto-chave: **o Bridge não substitui o MPV-RPC**. Ele é um complemento para “abrir no MPV”.

<a id="pt-recursos"></a>
### Recursos (atuais)

Somente recursos que existem no código/userscript atual estão listados aqui.

- **Integração com Stremio Web** via userscript modular (`@match https://web.stremio.com/*`), empacotado em `stremio-mpv-bridge/stremio-mpv.user.js`.
- **Botão flutuante do MPV** na UI do Stremio Web (abre o conteúdo atual no MPV) e **notificações toast empilhadas**.
- **Atalho de teclado** (padrão: `v`, configurável no modal de configurações).
- **Suporte a playlist**:
  - item único
  - modo em lote (episódio atual + N próximos; `extraEpisodes`, padrão `2`, intervalo `1..25`)
  - modo “all” (tentar enfileirar todos os episódios restantes)
  - modos de Auto-Fetch e ordem da fila: **Off**, **Next in order** ou **Next unwatched** (usando o histórico de assistidos do perfil ativo)
- **Menu de contexto com botão direito**: clique com o botão direito em um stream HTTP(S) na página do episódio e escolha **Play in MPV** mantendo o contexto completo para sincronização, retomada e Auto-Fetch.
- **Direct Link (com vínculo opcional ao episódio)**: abra qualquer URL arbitrária em **Advanced → Direct Link**, avulsa ou vinculada ao episódio selecionado no Stremio.
- **Preferências de reprodução e sync no modal**: configure **Resume from Stremio**, **Library Management**, **Auto-Fetch Episodes** e **Clear legacy playback data** diretamente em **MPV Bridge Settings**.
- **Modal central na página para retomada**: quando o modo `ask` está ativo com um perfil vinculado, o Stremio Web mostra um aviso central explicando a escolha no console.
- **Vínculo ao perfil ativo**: valida a chave do perfil ativo no Stremio Web e revoga automaticamente a autorização de sincronização se o perfil mudar ou sair.
- **Lista de provedores + ordem** no modal de configurações (embutidos + debrid + manifests custom).
  - Provedores embutidos: Torrentio, Comet, MediaFusion, Sootio, AIOStreams
  - Opções de debrid: Torbox, Real Debrid
  - Provedores custom: cole a URL do addon (o userscript pode resolver o nome via `/manifest.json`)
- **Endpoints do servidor local**: `GET /health`, `GET /diagnostics`, `POST /play`, `POST /config`, `POST /auto-fetch`, `POST /playlist/history`, `POST /playback/profile`, `POST /playback/revoke-auth`, `POST /playback/clear-legacy-context`.

Não é recurso (não afirmar):

- O Bridge não faz Discord Rich Presence nem scrobble MAL/Trakt/Simkl/Stremio por conta própria — isso fica no MPV-RPC.

<a id="pt-instalacao"></a>
### Instalação / configuração

#### Pré-requisitos

- Node.js 22+ e npm
- MPV instalado (defina `MPV_PATH` se ele não estiver no `PATH` do sistema)
- Um gerenciador de userscripts:
  - **Violentmonkey** (geralmente o mais simples)
  - Tampermonkey também funciona

#### 1) Instalar dependências (na raiz do workspace)

Na raiz do repositório:

```bash
npm install
```

#### 2) Iniciar o servidor Bridge

Na raiz do repositório:

```bash
npm run bridge
```

Por padrão ele escuta em:

- `http://localhost:9632`

#### 3) Instalar o userscript

Instale este arquivo no seu gerenciador de userscripts:

- `stremio-mpv-bridge/stremio-mpv.user.js`

Depois abra:

- https://web.stremio.com/

e confirme que o script está ativo.

> [!NOTE]
> O userscript usa por padrão `http://localhost:9632`.
> Se você mudar a porta do servidor (via `PORT`), atualize `CONFIG.SERVER_URL` em `stremio-mpv-bridge/userscript/src/constants.js`, rode `npm run build:userscript` e reinstale o `stremio-mpv.user.js` gerado.

<a id="pt-uso-simultaneo"></a>
### Uso simultâneo (terminal único recomendado)

#### Terminal único (recomendado)

Use o script `start:all` para rodar o app RPC e o bridge em um único terminal com um só comando:

```bash
npm run start:all
```

Isso inicia os dois serviços diretamente com o Node. O REPL interativo do app RPC (comandos como `status`, `episode-title`, `series-name`, `reload` e as opções numeradas `1` / `2` / `3` de retomada do Stremio) recebe a entrada do teclado, enquanto o servidor bridge roda em segundo plano.

> [!TIP]
> Comandos digitados no terminal vão para o REPL do RPC por padrão. Use `help` para ver os comandos disponíveis.

#### Dois terminais (também funciona)

Terminal A (app MPV-RPC):

```bash
npm start
```

Terminal B (servidor Bridge):

```bash
npm run bridge
```

> [!IMPORTANT]
> O comando correto do bridge neste repositório é **`npm run bridge`**.
> Referências antigas como `npm run start:bridge` estão desatualizadas.

<a id="pt-configuracao"></a>
### Configuração

#### Servidor Bridge (variáveis de ambiente)

O servidor do bridge lê o `.env` da raiz do repositório (compartilhado com o `mpv-rpc`):

- `PORT` — porta do servidor (padrão: `9632`)
- `MPV_PATH` — caminho para o executável do MPV. No Windows, `mpv` ou `mpv.com` sem caminho completo é resolvido automaticamente para `mpv.exe`, permitindo confirmar o PID do player via IPC; no Linux/macOS o padrão é `mpv` (via `PATH`). Defina `MPV_PATH` explicitamente se o MPV não estiver no `PATH`.
- `MPV_IPC_PATH` — caminho do IPC compartilhado com o `mpv-rpc` (padrão no Windows: `\\.\pipe\mpv`; Linux/macOS: `/tmp/mpv-socket`).

> [!TIP]
> O jeito recomendado é definir `MPV_PATH` no arquivo **`.env`** na raiz do projeto (compartilhado com o app RPC).
> Exemplo de entrada no `.env`:
> ```dotenv
> MPV_PATH=C:\Program Files\mpv\mpv.exe
> ```

Também pode ser passado via variável de ambiente:

Windows (PowerShell):

```powershell
$env:MPV_PATH="C:\Program Files\mpv\mpv.exe"
npm run bridge
```

macOS / Linux (bash/zsh):

```bash
MPV_PATH=/usr/bin/mpv npm run bridge
```

#### Configurações do userscript (dentro do Stremio Web)

O userscript tem um modal (**MPV Bridge Settings**) que permite ajustar:

- Provedores ativos (habilitar/desabilitar, adicionar URLs custom, reordenar)
- Modo de playlist / Stream Mode (`single`, `batch`, `all`) e quantidade de episódios extras (`1..25` no modo batch)
- Atalho de teclado (padrão `v`)
- **Playback → Auto-Fetch Episodes**: escolha **Off**, **Next in order** (padrão) ou **Next unwatched**.
  - **Off** desliga a adição automática perto do fim da fila. **Stream Mode** continua definindo quantos episódios entram em ordem na abertura.
  - **Next unwatched** usa o histórico do perfil ativo para os próximos episódios da fila inicial e do Auto-Fetch. O episódio escolhido sempre abre primeiro. A preferência de ordem vale na próxima abertura.
  - Séries com ID IMDb usam o catálogo do Cinemeta. Para séries e animes com IDs próprios, o bridge consulta por HTTPS os addons de metadados instalados no perfil ativo. Ele usa a ordem de assistidos do Stremio e preserva os IDs exatos dos episódios, incluindo Kitsu e entradas MAL com episódios IMDb. Quando o catálogo ou o histórico fica indisponível, ambíguo ou inconsistente, a fila segue em ordem sequencial.
- **Playback → Resume from Stremio**: escolha **Never** (padrão), **Ask** ou **Always** (exige `STREMIO_SYNC=true` no `.env` do RPC).
- **Advanced → Library Management**: escolha **Do not create** (padrão), **Continue Watching** ou **Add to Library** para títulos IMDb ausentes.
- **Advanced → Direct Link**: abra uma URL de stream avulsa ou vinculada ao episódio selecionado no Stremio.
- **Advanced → Clear legacy playback data**: remove associações locais antigas de títulos e Auto-Fetch gravadas por versões anteriores sem afetar configurações ativas, credenciais ou progresso no Stremio.

#### URL do bridge no userscript (mismatch de porta)

A URL do servidor fica definida em `CONFIG.SERVER_URL` (padrão: `http://localhost:9632`) no arquivo `stremio-mpv-bridge/userscript/src/constants.js`.

Se seu bridge não estiver na porta `9632`, edite `CONFIG.SERVER_URL` em `stremio-mpv-bridge/userscript/src/constants.js`, rode `npm run build:userscript` para regenerar `stremio-mpv-bridge/stremio-mpv.user.js` e reinstale / salve novamente o script no gerenciador.

<a id="pt-stremio-sync"></a>
### Stremio Sync (com MPV-RPC)

Defina `STREMIO_SYNC=true` no `.env` do RPC para sincronizar o progresso do perfil ativo. As escolhas feitas em **MPV Bridge Settings** (**Resume from Stremio** em **Playback** e **Library Management** em **Advanced**) passam a valer na próxima abertura com a sincronização ativa; o RPC usa as configurações do `.env` quando o cliente do bridge não envia uma preferência.

#### Retomada remota (`STREMIO_RESUME`)

- `ask`: o Stremio Web abre um popup central ao iniciar o MPV com um perfil vinculado. Quando há uma posição salva, o console do RPC mostra as duas posições em `HH:MM:SS` por 30 segundos. Digite `1` para retomar do Stremio, `2` para manter a reprodução do MPV ou `3` para começar do início e pressione Enter. O MPV continua tocando enquanto você decide e mantém a reprodução se você escolher a posição local ou se a oferta expirar. Começar do zero vale para aquela abertura; quando houver progresso suficiente para sincronizar, ele poderá substituir a posição antiga se o item no Stremio ainda corresponder ao estado apresentado.
- `always`: prioriza automaticamente a posição verificada do Stremio ao abrir, mesmo se o MPV tiver carregado uma posição local com o watch-later. A configuração anterior (`true` ou `1`) preserva a posição local se o MPV já tiver avançado.
- `never` ou `false`: desativa a retomada (padrão).

A retomada vale para o item selecionado, com ID de vídeo e duração compatíveis no perfil ativo. Os próximos itens da fila começam normalmente. Fazer um seek manual ou trocar de item ou perfil invalida a escolha pendente (seeks internos no lugar disparados por scripts de filtro do MPV não cancelam a oferta ativa). Se a leitura remota falhar, o MPV continua da posição local. Filmes exigem um cliente do bridge que forneça seu contexto no Stremio.

#### Conciliação de histórico de assistidos (`STREMIO_HISTORY`)

Defina `STREMIO_HISTORY=true` junto com `STREMIO_SYNC=true` para conciliar o histórico do perfil ativo. O RPC consulta o item atual ao abrir, ao trocar de episódio e antes de preparar uma gravação. Se outro cliente mudar a posição salva durante a sessão do bridge, o MPV continua tocando localmente e o RPC preserva a posição remota até você reabrir o título. Cada marcação usa o histórico de episódios verificado mais recente, incluindo desmarcações observadas durante a sessão. Alterações simultâneas ainda podem ocorrer entre a leitura e a gravação, pois o cliente público do Stremio envia o item inteiro sem uma versão esperada ([Requisição ao datastore do Stremio](https://stremio.github.io/stremio-core/src/stremio_core/types/api/request.rs.html#626-672)).

O Stremio Sync também consulta a biblioteca antes de gravar e preserva o campo de assistidos quando uma mudança no catálogo impede mapear os episódios com segurança.

#### Criação de itens na biblioteca (`STREMIO_LIBRARY_CREATION`)

`STREMIO_LIBRARY_CREATION` define como o Sync trata títulos ausentes no perfil ativo:
- `off` (padrão): atualiza apenas os registros existentes.
- `continue-watching`: cria um registro temporário fora da biblioteca.
- `add-to-library`: inclui o título na biblioteca salva.

A criação exige progresso útil pelo bridge, ID IMDb verificado e metadados correspondentes no Cinemeta. Itens removidos manualmente são preservados.

#### Vínculo de perfil e flush ao encerrar

- **Vínculo de perfil**: o Stremio Sync verifica se a chave do perfil ativo do Stremio Web corresponde ao perfil que abriu o item. Depois de atualizar o bridge e o userscript, abra o item novamente para vincular o perfil. A aba monitorada revoga a autorização da reprodução ao detectar troca de perfil ou logout. A reprodução local e o Auto-Fetch continuam disponíveis quando a sincronização da biblioteca estiver suspensa.
- **Flush ao encerrar**: com `STREMIO_SYNC=true`, fechar normalmente o MPV ou o RPC tenta salvar a última posição válida. Quando o próprio RPC encerra normalmente ou recebe um sinal do sistema, ele dá até quatro segundos para a fila do Stremio terminar. Se a rede travar, o RPC cancela a requisição ativa e informa que a última gravação ficou sem confirmação.

<a id="pt-fluxos"></a>
### Fluxos de uso

#### Primeiro uso (setup inicial)

1) Rode o bridge: `npm run bridge` (ou `npm run start:all` para incluir o MPV-RPC).
2) Instale/ative o userscript no navegador.
3) Abra o Stremio Web.
4) Abra as configurações do userscript (ícone de engrenagem ao lado do botão do MPV).
5) (Opcional) Adicione ou reordene provedores e configure as preferências de reprodução (Auto-Fetch, Retomada, Gerenciamento de Biblioteca).
6) Escolha o modo de playlist:
   - **Single** para “tocar só este episódio”
   - **Batch** para “tocar este episódio + próximos N”
   - **All** para “tentar enfileirar tudo o que falta”
7) Clique no botão do MPV (ou pressione o atalho) em um episódio ou filme.

#### Uso diário

1) Inicie ambos os serviços (recomendado):
   ```bash
   npm run start:all
   ```
   (Ou inicie separadamente: `npm start` + `npm run bridge` em dois terminais.)
2) Escolha um episódio ou filme no Stremio Web.
3) Clique no botão do MPV (ou use o atalho).
4) O MPV abre com uma playlist `.m3u` temporária.

#### Abrir um stream específico (menu de contexto)

Para abrir um stream HTTP(S) específico, clique nele com o botão direito na página do episódio e escolha **Play in MPV**. O bridge abre esse stream como primeiro item e usa o episódio selecionado para sincronização, retomada e Auto-Fetch.

#### Usar seu próprio link de vídeo (Direct Link)

Para usar seu próprio link de vídeo, selecione o episódio no Stremio Web, abra **Advanced → Direct Link**, cole o endereço e marque **This link is the selected Stremio episode**. Clique em **Open** para abrir seu link com o episódio verificado e o perfil ativo. A playlist inicial tem um item e segue as preferências de sincronização, retomada e Auto-Fetch. Deixe a opção desmarcada para abrir um link avulso.

<a id="pt-troubleshooting"></a>
### Solução de problemas e diagnóstico

#### Endpoint de diagnóstico e logs

- Se o título, episódio ou sincronização divergir, abra `http://127.0.0.1:9632/diagnostics` enquanto o item estiver no MPV. O relatório mostra as versões do bridge e do userscript, o protocolo, os IDs do item selecionado, o estado da autorização, a origem do título e um ID de diagnóstico para cruzar os logs.
- O RPC exibe a própria versão ao iniciar. Com `DEBUG=true`, `.anime_cache/stremio_sync_log.txt` e `.anime_cache/stremio_api_log.txt` registram a identidade verificada e a origem do título com o mesmo ID de diagnóstico.
- Use `SYNC_DRY_RUN=true` para simular as atualizações de biblioteca e as requisições de Auto-Fetch sem enviá-las.
- Ao reportar incompatibilidades, anote o ID da sessão, o ID do item da biblioteca, o ID do vídeo, a versão do userscript e a versão da tela Sobre do Stremio Web. Sempre remova tokens e URLs assinadas antes de compartilhar logs.

#### Limpar dados de reprodução antigos

Para limpar títulos incorretos gravados por versões antigas, inicie o bridge e abra **MPV Bridge Settings → Advanced → Clear legacy playback data**. A ação remove as associações antigas de títulos e do Auto-Fetch da configuração local, preservando a sessão ativa, as configurações, as credenciais e o histórico no Stremio. Abra o episódio afetado novamente para recriar os dados de reprodução.

#### Bridge não alcançável (botão não faz nada / dá erro)

Checklist:

- O bridge está rodando em algum terminal? (`npm run bridge` ou `npm run start:all`)
- A porta está correta? (padrão `9632`)
- O health check funciona?
  - Abra no navegador: `http://localhost:9632/health`
  - Esperado: JSON com `status: "ok"`

Se você alterou `PORT`, atualize também `CONFIG.SERVER_URL` em `stremio-mpv-bridge/userscript/src/constants.js` e gere novamente com `npm run build:userscript`.

#### Problema no caminho do MPV (bridge roda, mas o MPV não abre)

Sintomas:

- O bridge imprime erro ao receber `POST /play`.
- Nenhuma janela do MPV aparece.

Correção:

- Defina `MPV_PATH` apontando para o executável do MPV no `.env`.
  - Windows: `C:\Program Files\mpv\mpv.exe`
  - Linux: `/usr/bin/mpv`
  - Se você usa `flatpak`, talvez precise de um wrapper em vez de um caminho direto.

#### Userscript inativo (não aparece botão do MPV)

Checklist:

- Confirme que o gerenciador de userscripts está habilitado.
- Confirme que o script está ativo para `https://web.stremio.com/*`.
- Recarregue a página após ativar.

#### Porta diferente (mismatch)

Sintomas:

- O health do bridge funciona em outra porta, mas o userscript continua mirando `9632`.

Correção:

- Rode o bridge em `9632` (padrão) **ou** atualize `CONFIG.SERVER_URL` em `stremio-mpv-bridge/userscript/src/constants.js`, rode `npm run build:userscript` e reinstale o script.

<a id="pt-contrato"></a>
### Contrato (endpoints)

O servidor do bridge escuta apenas em `127.0.0.1` e expõe endpoints locais:

- `GET /health` — checagem de status e `MPV_PATH` configurado
- `GET /diagnostics` — versões ativas, protocolo, IDs da mídia, estado da autorização, origem do título e ID de diagnóstico
- `POST /play` — abre um ou mais itens no MPV e registra o contexto verificado de reprodução
- `POST /config` — salva as configurações do userscript em `.config/.stremio-mpv-config.json`
- `POST /auto-fetch` — resolve e enfileira próximos episódios para a sessão ativa via IPC do MPV
- `POST /playlist/history` — consulta o histórico de assistidos do perfil ativo para playlists **Next unwatched**
- `POST /playback/profile` — vincula ou atualiza o contexto do perfil ativo no Stremio Web
- `POST /playback/revoke-auth` — revoga a autorização de sincronização quando a aba monitorada sai ou troca de perfil
- `POST /playback/clear-legacy-context` — limpa associações locais antigas de títulos e Auto-Fetch

> [!IMPORTANT]
> O acompanhamento de reprodução e integrações (Discord, provedores de metadados, sync MAL/Trakt/Simkl/Stremio) ficam no app MPV-RPC, não neste bridge.

<a id="pt-faq"></a>
### FAQ + limitações

**O Bridge funciona sem o MPV-RPC?**

Sim. O Bridge consegue abrir o MPV sozinho. O MPV-RPC é opcional e fornece Discord Rich Presence, resolução de metadados, sincronização (MAL/Trakt/Simkl/Stremio) e disparo de Auto-Fetch.

**O Bridge usa o IPC do MPV?**

Sim, para ações pontuais: anexar episódios do Auto-Fetch via `loadlist` e confirmar o PID do player MPV no Windows. O monitoramento contínuo da reprodução, atualizações do Discord e sincronização continuam no MPV-RPC.

**Dá para mudar a URL do bridge pela UI?**

Ainda não. A URL fica em `CONFIG.SERVER_URL` no arquivo `stremio-mpv-bridge/userscript/src/constants.js` (recompilado com `npm run build:userscript`).

**O que significa “suporte a playlist” aqui?**

O userscript pode enviar múltiplas URLs (episódio atual + próximos, em ordem ou próximos não assistidos) e o bridge transforma isso em um `.m3u` com títulos que o MPV carrega.

**Limitações importantes**

- O bridge é local (`127.0.0.1`) e voltado para uso pessoal.
- Se o MPV não estiver no `PATH` do sistema, defina `MPV_PATH` no `.env`.
- Se você mudar a porta, recompile o userscript com o `CONFIG.SERVER_URL` correspondente.

<a id="pt-seguranca"></a>
### Nota rápida de segurança/privacidade

- O bridge escuta em `127.0.0.1` (`localhost`) e foi pensado para rodar na sua máquina.
- O userscript envia URLs de stream e contexto do perfil para o seu bridge local para abrir o MPV e vincular o Stremio Sync.
- Trate URLs de stream e chaves de autenticação do Stremio como sensíveis: nunca cole URLs assinadas ou tokens em logs públicos ou issues.
