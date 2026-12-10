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
- [Usage flows](#en-usage-flows)
- [Troubleshooting](#en-troubleshooting)
- [Contract (endpoints)](#en-contract)
- [FAQ + limitations](#en-faq)
- [Security / privacy note](#en-security)

---

<a id="en-overview"></a>
### Overview

**Stremio MPV Bridge** lets **Stremio Web** hand off playback to **MPV**.

It does this with two pieces:

1) a **browser userscript** that runs on `https://web.stremio.com/*`
2) a **local bridge server** (`stremio-mpv-bridge/server.js`) that receives a playlist and spawns MPV

If you also run **MPV-RPC** (`npm start` in this repo), you can get your usual MPV-RPC features while the Bridge focuses on “open this Stremio stream in MPV”.

<a id="en-why-bridge-rpc"></a>
### Why use Bridge + MPV-RPC together

The Bridge and the RPC app solve different parts of the workflow:

- **Bridge**: “From Stremio Web, open the selected stream in MPV (optionally as a playlist).”
- **MPV-RPC (this repo’s main app)**: “While MPV is playing, read MPV state and drive integrations (e.g., Discord Rich Presence; optional anime metadata / MAL sync depending on your config).”

Practical daily workflow (typical):

1) Start both services with a single command: `npm run start:all`
   (or run them separately: `npm start` + `npm run bridge`)
2) In Stremio Web, click the MPV button (or your shortcut) to open the episode in MPV.

Benefits:

- You keep Stremio’s discovery/UI, but playback happens in MPV.
- MPV gets you advanced playback controls, audio/subtitle handling, and your existing MPV configuration.
- Auto-fetched series and anime episodes appear in the queue as `Series S04E10 - Episode title` (or just series/episode when the provider has no title). The bridge uses titled M3U entries and enables title display for its MPV sessions.
- Bridge sessions disable directory playlist auto-creation (`--autocreate-playlist=no`), so unrelated files in the temporary folder cannot join the playlist. This does not change your MPV configuration file.
- The Bridge is intentionally small and local; the RPC app remains the place for “rich presence / metadata / sync”.

<a id="en-architecture"></a>
### Architecture at a glance

```
Stremio Web (browser)
  └─ userscript (stremio-mpv.user.js)
       └─ HTTP to local bridge
            ├─ GET  http://localhost:9632/health
            └─ POST http://localhost:9632/play   (playlist / urls)
                 └─ spawns MPV (MPV_PATH) with a temporary .m3u playlist

Meanwhile (optional, but recommended):
MPV-RPC app (npm start)
  └─ connects to MPV IPC and publishes activity (Discord / metadata / MAL sync if enabled)
```

Key point: **the Bridge does not replace MPV-RPC**. It’s an “open in MPV” companion.

<a id="en-features"></a>
### Features (current)

Only features that exist in the current code/userscript are listed here.

- **Stremio Web integration** via userscript (`@match https://web.stremio.com/*`).
- **Floating MPV button** inside Stremio Web UI (opens the currently selected content in MPV).
- **Keyboard shortcut** (default: `v`, configurable in the userscript settings modal).
- **Playlist support**:
  - single item
  - batch mode (loads current + N next episodes; `extraEpisodes`, default `2`, range `1..25`)
  - “all” mode (attempt to load all remaining episodes)
- **Provider list + ordering** inside a settings modal (built-in + debrid + custom manifests).
  - Built-in providers include: Torrentio, Comet, MediaFusion, Sootio, AIOStreams
  - Debrid options include: Torbox, Real Debrid
  - Custom providers: paste an addon URL (the userscript can resolve a display name via `/manifest.json`)
- **Open arbitrary URL** from the settings modal (handy for quick testing).
- **Local server endpoints**:
  - `GET /health` (returns `{ status: "ok", mpvPath: ... }`)
  - `POST /play` (accepts a playlist and starts MPV)

Non-features (intentionally not claimed):

- The Bridge does not itself do Discord Rich Presence / MAL sync.

<a id="en-install"></a>
### Install / setup

#### Prerequisites

- Node.js + npm
- MPV installed (you may need to set `MPV_PATH` if it’s not in the default location)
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
> If you change the server port (via `PORT`), you must also update the userscript’s `SERVER_URL` constant to match.

<a id="en-concurrent"></a>
### Concurrent usage (single terminal recommended)

### Single terminal (recommended)

Use the `start:all` script to run both the RPC app and the bridge in one terminal with a single command:

```bash
npm run start:all
```

This launches both services. The RPC app's interactive REPL (for commands like `status`, `set`, `rename`) receives keyboard input, while the bridge server runs silently in the background.

> [!TIP]
> Commands typed into the terminal go to the RPC REPL by default. Use `help` to see available commands.

Can also be run in separate terminals:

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

The bridge server reads:

- `PORT` — server port (default: `9632`)
- `MPV_PATH` — full path to your MPV executable. The default is `mpv.exe` on Windows and `mpv` on other platforms. On Windows, point to `mpv.exe` so the bridge can match the player PID over IPC.
  - default in code: `"mpv"` (resolves via system `PATH` on Linux/macOS; Windows users should set it explicitly)

> [!TIP]
> The recommended way is to set `MPV_PATH` in the **`.env` file** at the project root (shared with the RPC app).
> Example `.env` entry:
> ```
> MPV_PATH=C:\Program Files\mpv\mpv.exe
> ```

Can also be passed via environment variable:

Windows (PowerShell):

```powershell
$env:MPV_PATH="C:\\Program Files\\mpv\\mpv.exe"
npm run bridge
```

macOS / Linux (bash/zsh):

```bash
MPV_PATH=/usr/bin/mpv npm run bridge
```

#### Userscript settings (inside Stremio Web)

The userscript includes a settings modal (“MPV Bridge Settings”) that lets you adjust:

- Active providers (enable/disable, add custom provider URLs, reorder)
- Playlist mode (`single`, `batch`, `all`)
- Extra episodes count (only in batch mode)
- Keyboard shortcut (default `v`)

Under **MPV Bridge Settings → Playback → Auto-Fetch Episodes**, choose **Off**, **Next in order** (default), or **Next unwatched**. **Off** stops automatic additions near the end of the queue. **Stream Mode** still determines how many episodes initially load in order. **Next unwatched** uses the active profile's watched history for upcoming entries in the initial playlist and AutoFetch. The episode you choose always opens first. The queue order preference takes effect on the next opening.

IMDb series use their Cinemeta catalog. For series and anime with addon-specific IDs, the bridge checks the metadata addons installed in the active Stremio profile over HTTPS. It uses the Stremio watched order and keeps the exact episode IDs, including Kitsu and MAL entries that use IMDb video IDs. If the catalog or watched history is ambiguous, unavailable or inconsistent, the bridge queues episodes in order.

#### Userscript bridge URL (port mismatch)

Currently, the bridge URL is a constant in the userscript:

- `CONFIG.SERVER_URL` (default: `http://localhost:9632`)

If your bridge is not on `9632`, edit that value in `stremio-mpv-bridge/stremio-mpv.user.js`, then re-install / re-save the script in your userscript manager.

<a id="en-usage-flows"></a>
### Usage flows

#### First-time setup flow

1) Run the bridge: `npm run bridge`
2) Install/enable the userscript in your browser.
3) Open Stremio Web.
4) Open the userscript settings (gear icon next to the MPV UI button).
5) (Optional) Add or reorder providers.
6) Pick a playlist mode:
   - **Single** for “just play this episode”
   - **Batch** for “play this episode + next N”
   - **All** for “try to enqueue everything remaining”
7) Click the MPV button (or press your shortcut) on an episode.

#### Daily use flow

1) Start both services (recommended):
   ```bash
   npm run start:all
   ```
   (Or run them separately: `npm start` + `npm run bridge` in two terminals.)
2) Browse in Stremio Web and pick an episode.
3) Click the MPV button (or press the shortcut).
4) MPV opens with a temporary `.m3u` playlist.

To open a specific HTTP(S) stream, right-click it on the episode page and choose **Play in MPV**. The bridge opens that stream as the first item and uses the selected episode for sync, resume and Auto-Fetch.

To use your own stream URL, select the episode in Stremio Web, open **Advanced → Direct Link**, paste the URL, and check **This link is the selected Stremio episode**. Click **Open** to play your URL using the verified episode and active profile. The opening has one playlist item and uses the configured preferences for Stremio sync, resume and Auto-Fetch. Leave the option unchecked for standalone playback.

<a id="en-troubleshooting"></a>
### Troubleshooting

#### Bridge not reachable (button does nothing / errors)

Checklist:

- Is the bridge running in a terminal? (`npm run bridge`)
- Is the port correct? (default is `9632`)
- Does the health check work?
  - Open in your browser: `http://localhost:9632/health`
  - Expected: JSON with `status: "ok"`

If you changed `PORT`, also update the userscript’s `CONFIG.SERVER_URL`.

#### MPV path issues (bridge runs, but MPV never opens)

Symptoms:

- Bridge prints an error on `POST /play`.
- No MPV window appears.

Fix:

- Set `MPV_PATH` to your MPV executable.
  - Windows example: `C:\\Program Files\\mpv\\mpv.exe`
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

- Either run the bridge on `9632` (default), or edit the userscript `CONFIG.SERVER_URL` to match your chosen port.

<a id="en-contract"></a>
### Contract (endpoints)

The Bridge server is intentionally minimal.

- `GET /health` — status check
- `POST /play` — open one or more items in MPV and register their playback context
- `POST /config` — save userscript settings
- `POST /auto-fetch` — queue upcoming episodes for the active playback session

For playback diagnostics, record the session ID, library item ID, video ID and the installed userscript version. With `DEBUG=true`, MPV-RPC writes details to `.anime_cache/stremio_sync_log.txt` and `.anime_cache/stremio_api_log.txt`. Use `SYNC_DRY_RUN=true` to preview the RPC's library updates and AutoFetch requests without sending them. Keep tokens and signed stream URLs out of shared logs.

Stremio Sync reads the library before updating it and preserves the remote watched field when a catalog change prevents a reliable mapping. A simultaneous write from another Stremio client can still race that update.

Set `STREMIO_SYNC=true` in the RPC's `.env` to enable progress sync for the active profile. Choose **Resume from Stremio** under **MPV Bridge Settings → Playback** (default **Never**), and **Library Management** under **Advanced** (default **Do not create**). These choices take effect on the next opening with sync enabled. The RPC uses its `.env` settings when a bridge client sends no choice.

- With `ask` enabled, Stremio Web opens a centered dialog when opening MPV with a linked profile. When a saved position is available, the RPC console displays both positions as `HH:MM:SS` for 30 seconds. Type `1` to resume from Stremio, `2` to keep MPV playback, or `3` to start from the beginning, then press Enter. MPV keeps playing while you decide and stays where it is if you keep local playback or let the offer expire. Starting over applies to this opening. Once enough progress has accumulated to sync, it can replace the old position if the Stremio item still matches what was offered.
- `always` automatically prefers a verified Stremio position on opening, including when MPV has loaded a local watch-later position. The legacy `true` or `1` setting keeps an MPV position that has already advanced.
- `never` or `false` disables the resume feature. This is the default.

Resume applies to the selected item with a matching video ID and duration for the active profile. Playlist items opened by advancing the queue start normally. A manual seek, item change or profile change invalidates a pending choice. If the remote read fails, MPV keeps playing from its local position. Movies require a bridge client that provides their Stremio context.

Set `STREMIO_HISTORY=true` with `STREMIO_SYNC=true` to reconcile the active profile's history. The RPC reads the current library item at opening or episode changes and before preparing an update. If another client changes the video's saved position during the bridge session, MPV keeps playing locally and the RPC preserves the remote position until you reopen the title. Each watched mark uses the latest verified episode history, including any unmark observed during the session. Concurrent edits can still race the final read and write because the public Stremio client sends a whole item without an expected version. [Stremio datastore request](https://stremio.github.io/stremio-core/src/stremio_core/types/api/request.rs.html#626-672)

`STREMIO_LIBRARY_CREATION` controls how Stremio Sync handles a title missing from the active profile. `off` is the default and updates existing records only. `continue-watching` creates a temporary record outside the saved library. `add-to-library` adds the title to the saved library. Creation requires useful playback progress through the bridge, a verified IMDb item and matching Cinemeta metadata. Manually removed items are preserved.

Stremio Sync verifies that the key from the active Stremio Web profile belongs to the profile that opened the item. After updating the bridge and userscript, reopen the item to bind the profile. A monitored browser tab revokes its playback authorization when the profile changes or signs out. Local playback and AutoFetch can continue while library sync is unavailable.

When `STREMIO_SYNC=true`, closing MPV or the RPC normally attempts a final update with the last valid playback position. The RPC gives the Stremio queue up to four seconds to finish when the RPC exits normally or receives a shutdown signal. If the network stalls, it cancels the active request and reports that the last update could not be confirmed.

For a title or episode mismatch, open `http://127.0.0.1:9632/diagnostics` while the item is open in MPV. The report gives the bridge and userscript versions, playback protocol, selected item IDs, authorization state, title source and an ID for matching the logs. The RPC prints its own version on startup. With `DEBUG=true`, `.anime_cache/stremio_sync_log.txt` reports the verified identity and title source with the same diagnostic ID. Use the installed Stremio Web version from its About screen when reporting compatibility issues.

> [!IMPORTANT]
> If you’re looking for playback tracking and integrations (Discord/metadata/MAL), that belongs in the MPV-RPC app, not in this bridge.

To remove mismatched titles saved by an older bridge, start the bridge and select **MPV Bridge Settings → Advanced → Clear legacy playback data**. This clears old title and AutoFetch associations from the local config while preserving the active session, settings, credentials, and Stremio library progress. Reopen the affected episode to build fresh playback data.

<a id="en-faq"></a>
### FAQ + limitations

**Does the Bridge work without MPV-RPC?**

Yes. The Bridge can open MPV on its own. MPV-RPC is optional and provides the “while MPV plays, integrate with Discord/metadata/MAL” side.

**Does the Bridge control MPV over IPC?**

No. It spawns MPV with a temporary playlist file. MPV-RPC separately talks to MPV via IPC.

**Can I change the bridge URL from the UI?**

Not currently. The server URL is a constant (`CONFIG.SERVER_URL`) in the userscript.

**What does “playlist support” mean here?**

The userscript can send multiple URLs (current + next episodes) and the bridge converts them into a `.m3u` file that MPV loads.

**Limitations to be aware of**

- The bridge is local-only and intended for personal use.
- If your MPV path is non-standard, you must set `MPV_PATH`.
- If your port changes, you must keep userscript `SERVER_URL` in sync.

<a id="en-security"></a>
### Security / privacy note

- The bridge listens on `localhost` and is designed to be used from your machine.
- The browser userscript sends stream URLs to your local bridge so it can spawn MPV.
- Treat stream URLs as sensitive: they may include tokens or session identifiers depending on your addon/provider.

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
- [Fluxos de uso](#pt-fluxos)
- [Solução de problemas](#pt-troubleshooting)
- [Contrato (endpoints)](#pt-contrato)
- [FAQ + limitações](#pt-faq)
- [Nota rápida de segurança/privacidade](#pt-seguranca)

---

<a id="pt-descricao-geral"></a>
### Descrição geral

O **Stremio MPV Bridge** permite que o **Stremio Web** envie a reprodução para o **MPV**.

Ele funciona com duas partes:

1) um **userscript** que roda no navegador em `https://web.stremio.com/*`
2) um **servidor local (bridge)** (`stremio-mpv-bridge/server.js`) que recebe uma playlist e abre o MPV

Se você também rodar o **MPV-RPC** (`npm start` neste repositório), você mantém os recursos do MPV-RPC enquanto o Bridge cuida do “abrir o stream do Stremio no MPV”.

<a id="pt-por-que-bridge-rpc"></a>
### Por que usar Bridge + MPV-RPC juntos

O Bridge e o app principal (MPV-RPC) resolvem partes diferentes do fluxo:

- **Bridge**: “No Stremio Web, abrir o stream selecionado no MPV (opcionalmente como playlist).”
- **MPV-RPC (app principal deste repo)**: “Enquanto o MPV toca, ler o estado do MPV e alimentar integrações (ex.: Discord Rich Presence; e opcionalmente metadados/MAL sync dependendo da sua configuração).”

Fluxo prático do dia a dia (comum):

1) Inicie ambos os serviços com um único comando: `npm run start:all`
   (ou separadamente: `npm start` + `npm run bridge`)
2) No Stremio Web, clique no botão do MPV (ou use o atalho) para abrir o episódio no MPV.

Benefícios:

- Você continua usando a UI do Stremio, mas a reprodução acontece no MPV.
- O MPV oferece controles avançados, melhor manuseio de áudio/legendas e sua configuração pessoal.
- Episódios de séries e anime adicionados pelo auto-fetch aparecem na fila como `Série S04E10 - Título do episódio` (ou só série/episódio quando o provedor não informa o título). O bridge usa entradas M3U com título e habilita a exibição de títulos nas sessões do MPV que abre.
- Sessões abertas pelo bridge desativam a criação automática de playlist da pasta (`--autocreate-playlist=no`), evitando arquivos soltos na pasta temporária. Isso não altera seu arquivo de configuração do MPV.
- O Bridge é propositalmente simples e local; o MPV-RPC é onde ficam “presence / metadados / sync”.

<a id="pt-arquitetura"></a>
### Arquitetura em resumo

```
Stremio Web (navegador)
  └─ userscript (stremio-mpv.user.js)
       └─ HTTP para o bridge local
            ├─ GET  http://localhost:9632/health
            └─ POST http://localhost:9632/play   (playlist / urls)
                 └─ abre o MPV (MPV_PATH) com uma playlist .m3u temporária

Em paralelo (opcional, mas recomendado):
App MPV-RPC (npm start)
  └─ conecta no IPC do MPV e publica atividade (Discord / metadados / MAL sync se habilitado)
```

Ponto-chave: **o Bridge não substitui o MPV-RPC**. Ele é um complemento para “abrir no MPV”.

<a id="pt-recursos"></a>
### Recursos (atuais)

Somente recursos que existem no código/userscript atual estão listados aqui.

- **Integração com Stremio Web** via userscript (`@match https://web.stremio.com/*`).
- **Botão flutuante do MPV** na UI do Stremio Web (abre o conteúdo atual no MPV).
- **Atalho de teclado** (padrão: `v`, configurável no modal de configurações).
- **Suporte a playlist**:
  - item único
  - modo em lote (episódio atual + N próximos; `extraEpisodes`, padrão `2`, intervalo `1..25`)
  - modo “all” (tentar enfileirar todos os episódios restantes)
- **Lista de provedores + ordem** dentro de um modal de configurações (embutidos + debrid + manifests custom).
  - Provedores embutidos: Torrentio, Comet, MediaFusion, Sootio, AIOStreams
  - Opções de debrid: Torbox, Real Debrid
  - Provedores custom: cole a URL do addon (o userscript pode resolver o nome via `/manifest.json`)
- **Abrir URL manualmente** a partir do modal (útil para testes rápidos).
- **Endpoints do servidor local**:
  - `GET /health`
  - `POST /play`

Não é recurso (não afirmar):

- O Bridge não faz Discord Rich Presence / MAL sync por conta própria.

<a id="pt-instalacao"></a>
### Instalação / configuração

#### Pré-requisitos

- Node.js + npm
- MPV instalado (talvez você precise definir `MPV_PATH` se não estiver no caminho padrão)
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
> Se você mudar a porta do servidor (via `PORT`), também precisa atualizar a constante `SERVER_URL` no userscript.

<a id="pt-uso-simultaneo"></a>
### Uso simultâneo (terminal único recomendado)

### Terminal único (recomendado)

Use o script `start:all` para rodar o app RPC e o bridge em um único terminal com um só comando:

```bash
npm run start:all
```

Isso inicia ambos os serviços. O REPL interativo do app RPC (comandos como `status`, `set`, `rename`) recebe o input do teclado, enquanto o servidor bridge roda silenciosamente em segundo plano.

> [!TIP]
> Comandos digitados no terminal vão para o REPL do RPC por padrão. Use `help` para ver os comandos disponíveis.

### Dois terminais (ainda funciona)

Para usar **Bridge + MPV-RPC** ao mesmo tempo, rode os dois em paralelo:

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
> Se você encontrar referências antigas como `npm run start:bridge`, elas estão desatualizadas.

<a id="pt-configuracao"></a>
### Configuração

#### Servidor Bridge (variáveis de ambiente)

O servidor do bridge lê:

- `PORT` — porta do servidor (padrão: `9632`)
- `MPV_PATH` — caminho completo para o executável do MPV. O padrão é `mpv.exe` no Windows e `mpv` nos demais sistemas. No Windows, aponte para `mpv.exe` para o bridge conseguir confirmar o PID do player via IPC.
  - padrão no código: `"mpv"` (resolve via `PATH` do sistema no Linux/macOS; usuários Windows devem definir explicitamente)

> [!TIP]
> O jeito recomendado é definir `MPV_PATH` no arquivo **`.env`** na raiz do projeto (compartilhado com o app RPC).
> Exemplo de entrada no `.env`:
> ```
> MPV_PATH=C:\Program Files\mpv\mpv.exe
> ```

Também pode ser passado via variável de ambiente:

Windows (PowerShell):

```powershell
$env:MPV_PATH="C:\\Program Files\\mpv\\mpv.exe"
npm run bridge
```

macOS / Linux (bash/zsh):

```bash
MPV_PATH=/usr/bin/mpv npm run bridge
```

#### Configurações do userscript (dentro do Stremio Web)

O userscript tem um modal (“MPV Bridge Settings”) com:

- Provedores ativos (habilitar/desabilitar, adicionar URLs custom, reordenar)
- Modo de playlist (`single`, `batch`, `all`)
- Quantidade de episódios extras (apenas no modo batch)
- Atalho de teclado (padrão `v`)

Em **MPV Bridge Settings → Playback → Auto-Fetch Episodes**, escolha **Off**, **Next in order** (padrão) ou **Next unwatched**. **Off** desliga a adição automática perto do fim da fila. **Stream Mode** continua definindo quantos episódios entram em ordem na abertura. **Next unwatched** usa o histórico do perfil ativo para os próximos episódios da fila inicial e do AutoFetch. O episódio escolhido sempre abre primeiro. A preferência de ordem vale na próxima abertura.

Séries com ID IMDb usam o catálogo do Cinemeta. Para séries e animes com IDs próprios, o bridge consulta por HTTPS os addons de metadados instalados no perfil ativo. Ele usa a ordem de assistidos do Stremio e preserva os IDs exatos dos episódios, incluindo Kitsu e entradas MAL com episódios IMDb. Quando o catálogo ou o histórico fica indisponível, ambíguo ou inconsistente, a fila segue em ordem sequencial.

#### URL do bridge no userscript (mismatch de porta)

No momento, a URL do servidor é uma constante no userscript:

- `CONFIG.SERVER_URL` (padrão: `http://localhost:9632`)

Se seu bridge não estiver na porta `9632`, edite esse valor em `stremio-mpv-bridge/stremio-mpv.user.js` e re-instale / re-salve o script no gerenciador.

<a id="pt-fluxos"></a>
### Fluxos de uso

#### Primeiro uso (setup inicial)

1) Rode o bridge: `npm run bridge`
2) Instale/ative o userscript no navegador.
3) Abra o Stremio Web.
4) Abra as configurações do userscript (ícone de engrenagem ao lado do botão do MPV).
5) (Opcional) Adicione ou reordene provedores.
6) Escolha o modo de playlist:
   - **Single** para “tocar só este episódio”
   - **Batch** para “tocar este episódio + próximos N”
   - **All** para “tentar enfileirar tudo o que falta”
7) Clique no botão do MPV (ou pressione o atalho) em um episódio.

#### Uso diário

1) Inicie ambos os serviços (recomendado):
   ```bash
   npm run start:all
   ```
   (Ou inicie separadamente: `npm start` + `npm run bridge` em dois terminais.)
2) Escolha um episódio no Stremio Web.
3) Clique no botão do MPV (ou use o atalho).
4) O MPV abre com uma playlist `.m3u` temporária.

Para abrir um stream HTTP(S) específico, clique nele com o botão direito na página do episódio e escolha **Play in MPV**. O bridge abre esse stream como primeiro item e usa o episódio selecionado para sincronização, retomada e Auto-Fetch.

Para usar seu próprio link de vídeo, selecione o episódio no Stremio Web, abra **Advanced → Direct Link**, cole o endereço e marque **This link is the selected Stremio episode**. Clique em **Open** para abrir seu link com o episódio verificado e o perfil ativo. A playlist inicial tem um item e segue as preferências de sincronização, retomada e Auto-Fetch. Deixe a opção desmarcada para abrir um link avulso.

<a id="pt-troubleshooting"></a>
### Solução de problemas

#### Bridge não alcançável (botão não faz nada / dá erro)

Checklist:

- O bridge está rodando em algum terminal? (`npm run bridge`)
- A porta está correta? (padrão `9632`)
- O health check funciona?
  - Abra no navegador: `http://localhost:9632/health`
  - Esperado: JSON com `status: "ok"`

Se você alterou `PORT`, também precisa atualizar `CONFIG.SERVER_URL` no userscript.

#### Problema no caminho do MPV (bridge roda, mas o MPV não abre)

Sintomas:

- O bridge imprime erro ao receber `POST /play`.
- Nenhuma janela do MPV aparece.

Correção:

- Defina `MPV_PATH` apontando para o executável do MPV.
  - Windows: `C:\\Program Files\\mpv\\mpv.exe`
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

- Rode o bridge em `9632` (padrão) **ou** edite `CONFIG.SERVER_URL` no userscript para bater com sua porta.

<a id="pt-contrato"></a>
### Contrato (endpoints)

O servidor do bridge é propositalmente minimalista.

- `GET /health` — checagem de status
- `POST /play` — abre um ou mais itens no MPV e registra o contexto de reprodução
- `POST /config` — salva as configurações do userscript
- `POST /auto-fetch` — enfileira próximos episódios para a sessão ativa

Para diagnosticar a reprodução, anote o ID da sessão, o ID do item da biblioteca, o ID do vídeo e a versão instalada do userscript. Com `DEBUG=true`, os detalhes ficam em `.anime_cache/stremio_sync_log.txt` e `.anime_cache/stremio_api_log.txt`. Use `SYNC_DRY_RUN=true` para ver as atualizações de biblioteca e as requisições do AutoFetch que o RPC faria. Ao compartilhar logs, remova tokens e URLs assinadas.

O Stremio Sync consulta a biblioteca antes de gravar e preserva o campo de assistidos quando uma mudança no catálogo impede mapear os episódios com segurança. Uma gravação simultânea de outro cliente Stremio ainda pode concorrer com essa atualização.

Defina `STREMIO_SYNC=true` no `.env` do RPC para sincronizar o progresso do perfil ativo. Escolha **Resume from Stremio** em **MPV Bridge Settings → Playback** (padrão **Never**) e **Library Management** em **Advanced** (padrão **Do not create**). As escolhas valem na próxima abertura com a sincronização ativa. O RPC usa as configurações do `.env` quando o cliente do bridge não envia uma escolha.

- Com `ask` ativo, o Stremio Web abre um popup central ao iniciar o MPV com um perfil vinculado. Quando há uma posição salva, o console do RPC mostra as duas posições em `HH:MM:SS` por 30 segundos. Digite `1` para retomar do Stremio, `2` para manter a reprodução do MPV ou `3` para começar do início. Depois, pressione Enter. O MPV continua tocando enquanto você decide e mantém a reprodução se você escolher a posição local ou se a oferta expirar. Começar do zero vale para aquela abertura. Quando houver progresso suficiente para sincronizar, ele poderá substituir a posição antiga se o item no Stremio ainda corresponder ao estado apresentado.
- `always` prioriza a posição verificada do Stremio ao abrir, mesmo se o MPV tiver carregado uma posição local com o watch-later. A configuração anterior, `true` ou `1`, preserva a posição local se o MPV já tiver avançado.
- `never` ou `false` desativa a retomada. Esse é o padrão.

A retomada vale para o item selecionado, com ID de vídeo e duração compatíveis no perfil ativo. Os próximos itens da fila começam normalmente. Fazer um seek manual ou trocar de item ou perfil invalida a escolha pendente. Se a leitura remota falhar, o MPV continua da posição local. Filmes exigem um cliente do bridge que forneça seu contexto no Stremio.

Defina `STREMIO_HISTORY=true` junto com `STREMIO_SYNC=true` para conciliar o histórico do perfil ativo. O RPC consulta o item atual ao abrir, ao trocar de episódio e antes de preparar uma gravação. Se outro cliente mudar a posição salva durante a sessão do bridge, o MPV continua tocando localmente e o RPC preserva a posição remota até você reabrir o título. Cada marcação usa o histórico de episódios verificado mais recente, incluindo desmarcações observadas durante a sessão. Alterações simultâneas ainda podem ocorrer entre a leitura e a gravação, pois o cliente público do Stremio envia o item inteiro sem uma versão esperada. [Requisição ao datastore do Stremio](https://stremio.github.io/stremio-core/src/stremio_core/types/api/request.rs.html#626-672)

`STREMIO_LIBRARY_CREATION` define como o Sync trata títulos ausentes no perfil ativo. `off` é o padrão e atualiza apenas os registros existentes. `continue-watching` cria um registro temporário fora da biblioteca. `add-to-library` inclui o título na biblioteca. A criação exige progresso útil pelo bridge, ID IMDb verificado e metadados correspondentes no Cinemeta. Itens removidos manualmente são preservados.

O Stremio Sync verifica se a chave do perfil ativo do Stremio Web corresponde ao perfil que abriu o item. Depois de atualizar o bridge e o userscript, abra o item novamente para vincular o perfil. A aba monitorada revoga a autorização da reprodução ao detectar troca de perfil ou logout. A reprodução local e o AutoFetch continuam disponíveis quando a sincronização da biblioteca estiver suspensa.

Com `STREMIO_SYNC=true`, fechar normalmente o MPV ou o RPC tenta salvar a última posição válida. Quando o próprio RPC encerra normalmente ou recebe um sinal do sistema, ele dá até quatro segundos para a fila do Stremio terminar. Se a rede travar, o RPC cancela a requisição ativa e informa que a última gravação ficou sem confirmação.

Se o título ou episódio divergir, abra `http://127.0.0.1:9632/diagnostics` enquanto o item estiver no MPV. O relatório mostra as versões do bridge e do userscript, o protocolo, os IDs do item selecionado, o estado da autorização, a origem do título e um ID para cruzar os logs. O RPC exibe a própria versão ao iniciar. Com `DEBUG=true`, `.anime_cache/stremio_sync_log.txt` registra a identidade verificada e a origem do título com o mesmo ID de diagnóstico. Use a versão da tela Sobre do Stremio Web ao reportar incompatibilidades.

> [!IMPORTANT]
> Se você busca acompanhamento da reprodução e integrações (Discord/metadados/MAL), isso deve ficar no app MPV-RPC, não neste bridge.

Para limpar títulos incorretos gravados por versões antigas, inicie o bridge e abra **MPV Bridge Settings → Advanced → Clear legacy playback data**. A ação remove as associações antigas de títulos e do AutoFetch da configuração local, preservando a sessão ativa, as configurações, as credenciais e o histórico no Stremio. Abra o episódio afetado novamente para recriar os dados de reprodução.

<a id="pt-faq"></a>
### FAQ + limitações

**O Bridge funciona sem o MPV-RPC?**

Sim. O Bridge consegue abrir o MPV sozinho. O MPV-RPC é opcional e fornece a parte de “integrar com Discord/metadados/MAL enquanto o MPV toca”.

**O Bridge controla o MPV via IPC?**

Não. Ele abre o MPV passando uma playlist temporária. O MPV-RPC fala com o MPV via IPC separadamente.

**Dá para mudar a URL do bridge pela UI?**

Ainda não. A URL é uma constante (`CONFIG.SERVER_URL`) dentro do userscript.

**O que significa “suporte a playlist” aqui?**

O userscript pode enviar múltiplas URLs (episódio atual + próximos) e o bridge transforma isso em um `.m3u` que o MPV carrega.

**Limitações importantes**

- O bridge é local e voltado para uso pessoal.
- Se o caminho do MPV for diferente, você precisa definir `MPV_PATH`.
- Se você mudar a porta, mantenha `SERVER_URL` do userscript sincronizado.

<a id="pt-seguranca"></a>
### Nota rápida de segurança/privacidade

- O bridge escuta em `localhost` e foi pensado para rodar na sua máquina.
- O userscript envia URLs de stream para o seu bridge local para que ele consiga abrir o MPV.
- Trate URLs de stream como sensíveis: dependendo do addon/provedor, podem existir tokens/sessões embutidos.
