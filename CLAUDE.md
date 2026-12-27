# Ganenblue-JS: Granblue Fantasy Automation Bot

**Version:** 1.0.0  
**Type:** Node.js + Electron application  
**Package Manager:** npm  
**Language:** JavaScript (ES modules)

## Project Overview

Ganenblue-JS is a browser automation bot for [Granblue Fantasy](https://granbluefantasy.jp/), a Japanese online RPG. It automates farming, raid backup farming, and battle sequences using Puppeteer for headless browser control and network monitoring.

**Key Capabilities:**
- Quest farming automation (repeatable quests)
- Raid backup assist farming (joining other players' raids)
- Full-auto and semi-auto battle modes
- Loot tracking (red/blue chests, gold bricks)
- Multi-profile support
- Network event monitoring for game state detection
- Headless or visible browser modes
- Both CLI and Electron GUI interfaces

## Technology Stack

**Core Dependencies:**
- **puppeteer** - Headless Chrome browser automation
- **puppeteer-extra** - Plugin system for Puppeteer (stealth, ReCAPTCHA handling)
- **commander** - CLI argument parsing
- **winston** - Structured logging
- **js-yaml** - YAML config file parsing
- **electron** - Desktop GUI framework
- **proxy-chain** - HTTP/HTTPS proxy support
- **user-agents** - User agent randomization
- **dotenv** - Environment variable loading

**Dev Dependencies:**
- **electron-builder** - Desktop app packaging
- **jest** - Testing framework
- **eslint** - Code linting
- **prettier** - Code formatting
- **esbuild** - JavaScript bundler
- **nodemon** - Auto-restart on file changes

## Project Structure

```
ganenblue-js/
├── src/
│   ├── bot/              # Bot modules for different automation modes
│   │   ├── index.js      # Module exports
│   │   ├── battle-handler.js    # Combat logic & battle state management
│   │   ├── quest-bot.js         # Quest farming orchestration
│   │   ├── raid-bot.js          # Raid backup assist farming
│   │   └── skip-bot.js          # Skill/spell skipping automation
│   │
│   ├── core/             # Core browser automation & game monitoring
│   │   ├── index.js               # Module exports
│   │   ├── browser.js             # Puppeteer browser manager
│   │   ├── login-handler.js       # Account authentication
│   │   ├── network-listener.js    # Network event detection & emission
│   │   └── page-controller.js     # DOM interaction & element control
│   │
│   ├── gui/              # Electron desktop application
│   │   ├── main.js       # Electron main process entry
│   │   ├── index.js      # GUI window creation & IPC setup
│   │   └── renderer.js   # Frontend UI logic
│   │
│   ├── cli/              # Command-line interface
│   │   ├── index.js      # CLI command definitions (Commander)
│   │   └── test-stealth.js   # Stealth plugin testing utility
│   │
│   └── utils/            # Shared utilities
│       ├── config.js     # YAML config loading & environment overrides
│       ├── logger.js     # Winston logging setup & scoped loggers
│       ├── memory-watchdog.js  # Memory usage monitoring
│       ├── notifier.js   # Desktop/console notifications
│       └── random.js     # Delay & randomization utilities
│
├── config/               # Configuration files
│   ├── default.yaml      # Main bot configuration
│   ├── selectors.yaml    # CSS selectors for DOM elements
│   ├── credentials.yaml  # Account login info (git-ignored)
│   └── credentials.example.yaml  # Credentials template
│
├── scripts/              # Utility scripts
│   └── audit-logs.js     # Log analysis tool
│
├── package.json          # Project metadata & scripts
└── .env.example          # Environment variables template
```

## Key Modules

### Core Browser Automation (`src/core/`)

**Browser (`browser.js`)**
- Manages Puppeteer browser instance lifecycle
- Configures stealth plugin to avoid bot detection
- Handles proxy configuration & user agent randomization
- Manages multiple pages/tabs

**PageController (`page-controller.js`)**
- DOM interaction wrapper around Puppeteer Page
- Methods: click selectors, fill inputs, wait for elements
- Resource blocking (disable image/CSS loading for speed)
- Turbo CSS mode for faster page rendering
- Error handling & retry logic

**NetworkListener (`network-listener.js`)**
- Monitors network responses for game API calls
- Emits events when specific responses arrive:
  - `battle:start` - Battle begins
  - `battle:result` - Battle ends with loot/rewards (also fired for daily `skip_raid` results)
  - `quest:skip_result` - Daily quest skip accepted (`ok`, `raidId`) or rejected (HTTP status)
  - `raid:error` - Raid entry failed (soldier/time limit)
  - `supporter:screen` - Raid supporter selection screen
  - Event parameters contain raw API response data
- EventEmitter-based architecture for loose coupling

**StealthEval (`stealth-eval.js`)**
- `cloakFunction()` — rewrites an evaluated function so puppeteer cannot stamp its
  `pptr:evaluate;<path>` sourceURL onto it
- `installStealthEval()` — patches `evaluate`, `evaluateHandle`, `waitForFunction` and
  `evaluateOnNewDocument` on a page; optionally routes evaluates through the isolated realm.
  Installed by `BrowserManager` on launch and again after a page recovery

**Fingerprint (`fingerprint.js`)**
- `deriveIdentity()` — builds a self-consistent identity from the browser's *own* UA
  (headless marker stripped) plus matching Client Hints metadata (brands, platform,
  platformVersion). Spoofing a random UA over a real build is worse than no spoofing:
  it contradicts navigator.platform, the UA-CH headers and the WebGL renderer at once
- `applyIdentity()` / `applyLocale()` — applies UA + Client Hints in one call, and
  optionally aligns timezone/Accept-Language with a proxy's exit region
- `auditFingerprint()` — runs in-page and grades what a detector would see:
  navigator.webdriver, headless UA, `cdc_`/driver globals, `window.gc`, empty plugins,
  zero outer dimensions, SwiftShader renderer, UA↔Client-Hints↔platform mismatches,
  the Notification permission mismatch. Logged once per launch (`stealth.audit_fingerprint`)

**LoginHandler (`login-handler.js`)**
- Account authentication flow
- Handles browser cache & session management

### Bot Modules (`src/bot/`)

**BattleHandler (`battle-handler.js`)**
- Orchestrates combat sequences
- Supports full-auto (all turns automatic) and semi-auto (manual ability use)
- Skill/summon refresh logic
- Auto-attack configuration
- Turn management & battle state tracking
- Tracks battle duration & turn count

**QuestBot (`quest-bot.js`)**
- Automation for repeatable quests
- Quest URL validation & navigation
- Loot tracking (rewards, drops, rare items)
- Multi-quest looping with configurable limits
- Pause/resume support

**RaidBot (`raid-bot.js`)**
- Raid backup assist automation (joins other players' raids)
- Supporter list scanning & filtering (by name, difficulty, element)
- Raid entry error handling:
  - Soldier limit reached (too many players)
  - Battle already completed
  - Recovers with retry logic
- Raid refresh to update the list
- Loot tracking: red chests, blue chests, gold bricks
- Honors/points tracking

**SkipBot (`skip-bot.js`)**
- Automated skill/spell usage during battles
- Predefined skill sequences per battle

**DailyBot (`daily-bot.js`)**
- Runs the daily "quest skip" targets (Omega Pro, Angel Halo Pro, Six Dragon Advent Pro, ...)
- No battle: opens each quest's supporter screen and clicks `.btn-usual-ok.se-quest-start`,
  which POSTs to `/rest/quest/questskip/skip`
  - HTTP 200 + `raid_id` → one skip consumed; rewards arrive on `/result/content/skip_raid/<raid_id>`
  - HTTP 500 → quest exhausted for the day; bot moves to the next entry
- Quest list lives in `config/default.yaml` under `daily.quests` (id/name/url/enabled)
- A rejected skip raises the game's error popup (`エラー` / `Error Code: B-001-…`);
  the page stays stuck behind it until its OK button is clicked, so the bot dismisses
  it before moving on. The CAPTCHA popup shares the same class
  (`.pop-usual.common-pop-error.pop-show`) and is checked first so it is never
  auto-dismissed — only the header text tells them apart
- Repeats each quest until it fails (`daily.repeat_until_fail`), capped by `daily.max_attempts_per_quest`
- Loot tracked via the shared `parseRewardChests()` helper (red/blue chests, gold bricks)
- Logs a per-quest result table at the end of the session

### Configuration System (`src/utils/config.js`)

- Loads `config/default.yaml` on startup
- Loads game selectors from `config/selectors.yaml`
- Merges environment variable overrides (e.g., `QUEST_URL=...`)
- Dot-notation access: `config.get('bot.quest_url')`
- Runtime updates: `config.set('bot.quest_url', 'https://...')`

### Logging System (`src/utils/logger.js`)

- Winston-based structured logging
- Log levels: info, warn, error, debug
- Scoped loggers for profile tracking: `createScopedLogger('p1')`
- Contextual prefixes: `[Quest]`, `[Raid]`, `[Error]`, etc.
- File & console output

### Session Pacing (`src/utils/humanizer.js`)

- `humanDelay()` — log-normal (right-skewed) delays. Uniform `randomDelay()` produces a
  flat histogram that is itself detectable once enough samples are collected server-side
- `SessionPacer` — per-session cadence: short pauses every few runs, real breaks every
  35–70 runs, a fatigue multiplier that stretches delays over ~4h, and a soft session cap
- `noteCaptcha()` — a CAPTCHA means the session is already scored as suspicious, so the
  pacer permanently tightens cadence for the rest of the run
- Configured under `pacing:` in `config/default.yaml`; wired into the QuestBot and RaidBot
  loops via `pauseBetweenRuns()` in `bot-common.js` (replaced the fixed `sleep(50)`)
- `pacing.speed_scale` — global multiplier on the default pauses around every click
  (explicit per-call delays, which race network responses, are left alone)
- `nextRefreshGap()` — draws the gap before each assist-list refresh. Right-skewed inside
  `raid.refresh_interval_ms` (most gaps near the low end), with a `refresh_linger_chance`
  of a much longer pause. Out-of-range draws are **resampled, never clamped**: clamping
  put ~11% of gaps onto exactly min or max, which is the constant the randomizer exists to
  avoid — there is a regression test pinning the commonest value under 1%
- `RaidBot.throttleRefresh()` — enforces that gap inside `refreshRaidSearch()`, so every
  refresh path obeys it, and credits time the raid cycle already spent. The list is
  otherwise polled as fast as the loop allows whenever no matching raid is on screen,
  which is the most server-visible behaviour in the bot. Defaults cap it at ~620
  refreshes/hour (mean gap ~5.8s); `[0, 0]` restores full-speed polling

### Notification System (`src/utils/notifier.js`)

- Discord webhook notifications for errors and captcha detection
- **Per-profile webhooks** - each profile's webhook is read from
  `config/credentials.yaml` (`profiles.<id>.discord_webhook`) via
  `config.getCredential()`, so p1 and p2 can target different channels
- No webhook configured for a profile → notifications silently disabled
- Configurable in the Electron GUI under each profile's Credentials section

### Utilities (`src/utils/`)

- **random.js** - `sleep()`, `randomDelay()` for natural timing
- **memory-watchdog.js** - RAM monitoring to prevent memory leaks
- **config.js** - Configuration management (see above)
- **logger.js** - Logging setup (see above)

## Running the Bot

### CLI Mode

```bash
# Start quest farming
npm cli -- start --url "https://game.granbluefantasy.jp/#quest/..." -n 50 -m full_auto

# Start raid backup farming
npm cli -- raid -n 100 -m full_auto

# Run the daily quest-skip list (all enabled entries, repeat until each fails)
npm cli -- daily
npm cli -- daily --only omega_pro angel_halo_pro --no-repeat
```

**Available CLI Commands:**
- `start` - Quest farming
- `raid` - Raid backup farming
- `daily` - Daily quest-skip list (`--only <ids...>`, `--no-repeat`, `--loop`)
- `--headless` - Run in headless mode (no visible browser)
- `-n, --max` - Max runs (0 = unlimited)
- `-m, --mode` - Battle mode (full_auto or semi_auto)

### GUI Mode (Electron)

```bash
npm start
```

Launches Electron desktop app with interactive UI controls.

### Development

```bash
npm test            # Run Jest tests
npm audit:logs      # Analyze bot logs
```

### Build Desktop App

```bash
npm dist            # Build NSIS installer for Windows
npm pack            # Build portable (no installer)
```

## Configuration

### `config/default.yaml`

Main configuration file. Structure:

```yaml
browser:
  browser_type: chrome   # locally installed Chrome, not the bundled Chromium
  headless: false
  timeout: 30000
  blockImages: false

bot:
  quest_url: ""
  max_quests: 0
  battle_mode: full_auto
  honor_target: 0

raid:
  max_raids: 0
  target_user: null
  auto_refresh: true
  refresh_interval: 30000

daily:
  repeat_until_fail: true
  max_attempts_per_quest: 20
  loop_list: false
  quests:
    - { id: omega_pro, name: Omega Pro, url: "https://...", enabled: true }
```

### `config/selectors.yaml`

CSS selectors for game elements (quest button, raid list, etc.). Maps UI element locations for reliable DOM queries across game updates.

### `config/credentials.yaml`

Account login credentials and per-profile secrets (git-ignored, use
`credentials.example.yaml` as template). One entry per profile; the GUI
reads/writes this format:

```yaml
profiles:
  p1:
    email: your-email@example.com
    password: your-password
    discord_webhook: ""  # optional, per-profile error/captcha alerts
  p2:
    email:
    password:
    discord_webhook: ""
```

Secrets are read via `config.getCredential('profiles.<id>.<key>')`, kept
separate from `config.get()` so they never live in the committed config.
A legacy top-level `mobage: {email, password}` format is also supported.

### Environment Variables (`.env`)

```bash
QUEST_URL=https://game.granbluefantasy.jp/#quest/...
HEADLESS=true
RAID_MAX=100
```

## Key Concepts

### Loot Tracking

The bot tracks battle rewards through network event monitoring:

- **Red Chests** - Common drops (bucket type `"4"`)
- **Blue Chests** - Rare drops (bucket type `"11"`)
- **Gold Bricks** - Crucial upgrade materials (item name `"Gold Brick"`)

Loot data comes from the `battle:result` network event.

### Error Handling

Network-based error detection:
- Raid soldier limit reached → Auto-retry from backup list
- Battle already started → Skip, refresh list, retry
- Connection timeout → Exponential backoff retry

### Multi-Profile Support

Bot can run multiple profiles simultaneously:
- Each profile has isolated logger: `createScopedLogger('p1')`, `createScopedLogger('p2')`
- Separate session management
- Independent configuration per profile

### Memory Management

- `MemoryWatchdog` monitors RAM usage
- Garbage collection hints on high memory
- Listener leak detection in NetworkListener (warns if count > 20 per event)

### Stealth Mode

Layered, in order of how detectors actually weight the signals:

0. **A current browser** — `browser.browser_type: chrome` (default) launches the locally
   installed, auto-updating Chrome. Puppeteer's bundled Chromium lags real stable by
   several majors (145 vs 153 when this was set), which is a free staleness signal. The
   bot keeps its own isolated profile directory, so the personal Chrome profile is untouched
1. **Coherence first** — `stealth.user_agent_mode: real` (default) keeps the browser's own
   UA and matching Client Hints. `random` is available but only safe behind a proxy whose
   region, GPU and fonts match the story the UA tells
2. **`puppeteer-extra-stealth`** — hides `navigator.webdriver`, patches plugins/permissions
3. **Audit** — `auditFingerprint()` reports remaining leaks at launch instead of assuming
   the plugin covered everything
4. **Behaviour** — `SessionPacer` breaks up the machine-perfect cadence that fingerprint
   work cannot hide (see Session Pacing above)

**Evaluate-path hardening** (`src/core/stealth-eval.js`, on by default):
- `cloak_evaluate` — puppeteer stamps `//# sourceURL=pptr:evaluate;<local script path>` on
  every evaluated function, so any Error raised during that call carries the marker *and
  this machine's absolute paths* in its stack, readable by the page via `new Error().stack`.
  Wrapping the function in one that declares its own sourceURL suppresses it (puppeteer
  only appends when `SOURCE_URL_REGEX` does not already match)
- `isolated_evaluate` — routes `page.evaluate` through puppeteer's isolated realm, so a page
  that has hooked DOM methods cannot observe the bot calling them. DOM and `window.location`
  are shared; only JS globals are not. Safe here because all 33 evaluate sites touch only
  DOM and `window.location`. Falls back to the main world if the realm is unavailable

Verified against `bot-detector.rebrowser.net` with this project's own launch config:
`sourceUrlLeak` and `mainWorldExecution` were both red before these fixes and are clean
after; `runtimeEnableLeak`, `navigatorWebdriver`, `pwInitScripts` and `viewport` were
already green.

Not a gap on this version: the **Runtime.Enable CDP leak** widely written up in 2024-25
blog posts. Puppeteer 24.37 no longer triggers it (detector reports green), and the classic
`Error.stack` getter probe no longer fires on Chrome 145 — the technique is stale. Note
`rebrowser-patches` does **not** apply to puppeteer-core 24.37 (it targets <= 24.8), and
downgrading to use it would ship an even older Chromium.

Requests: `stealth.block_resources` is the master switch and now defaults to **true**, so
trackers really are blocked by default — it previously defaulted to false, which meant no
interception was installed at all and nothing was filtered, this paragraph notwithstanding.

Which of the game's **own** resource types go with them is `stealth.blocked_asset_types`,
a list drawn from `image`, `media`, `font`, and it ships as `[media, font]`. A client that
fetches battle JSON but never the sprites is visible to the game server, not just to the
network, so this is a deliberate trade rather than a free win: `media` is pure waste once
`--mute-audio` is set, `font` is near-free on a sprite-based UI, and `image` is the one
that would actually be conspicuous — hence its absence. Set `[]` for trackers only. The old boolean `block_game_assets` still works as an all-three alias, but
only when the list is absent — an explicit `[]` wins.

## Development Notes

### Design Patterns

1. **EventEmitter** - NetworkListener emits game events (battles, raids, errors)
2. **Dependency Injection** - Bots accept page, logger, controller as constructor params
3. **Scoped Logging** - All logs include profile ID for traceability
4. **Configuration Management** - Centralized config with environment overrides
5. **Resource Cleanup** - All browser/listener instances cleaned up on shutdown

### Adding New Features

**To add a new bot mode:**
1. Create `src/bot/new-mode-bot.js` extending the base pattern
2. Integrate with NetworkListener event emissions
3. Add CLI command in `src/cli/index.js`
4. Update selectors in `config/selectors.yaml` if needed
5. Add configuration options to `config/default.yaml`

**To monitor new game events:**
1. Identify the API endpoint in browser DevTools
2. Add pattern detection in `NetworkListener._handleResponse()`
3. Emit new event: `this.emit('new:event', data)`
4. Subscribe in bot: `listener.on('new:event', handler)`

### Common Issues

- **Selector mismatches** - Game UI changes break CSS selectors → Update `selectors.yaml`
- **Bot detection** - Stealth plugin failure → Check Puppeteer version, disable headless testing
- **Memory leaks** - Long bot runs → Check NetworkListener listener counts, enable memory-watchdog
- **Network timeouts** - Slow connection → Increase timeout in `config/default.yaml`

## Testing

```bash
npm test            # Run all Jest tests
npm test -- --watch # Watch mode for TDD
```

Tests located in `__tests__/` directories parallel to source files.

## Deployment

### Desktop Application

```bash
npm dist
# Output: dist/Ganenblue-JS-Setup-1.0.0.exe
```

NSIS installer with auto-update support.

### Command-Line Tool

Install as global npm tool:

```bash
npm install -g .
gbf-bot start --url "https://..." -n 50
```

## Security Notes

- **Credentials** - Never commit `config/credentials.yaml`. Use `.env` or pass via CLI.
- **Session tokens** - Stored in Puppeteer cache, not logged.
- **Network monitoring** - Only reads API responses, doesn't modify requests.
- **Proxy support** - Configured in browser settings for anonymity.

## Stack Alternatives

Current stack is the right call for this use case. Notable alternatives if pain points arise:

- **Playwright** > Puppeteer — better multi-tab handling, built-in wait strategies. Stealth plugins less mature; GBF requires Chrome specifically so multi-browser support is moot.
- **Pino** > Winston — 5-10x faster logging, lower overhead at high raid volumes.
- **Tauri** > Electron — smaller bundle, lower RAM, Rust backend. High migration cost for marginal desktop-tool benefit.

## License

ISC

## Author

Ganendra
