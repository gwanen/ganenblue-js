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
│   │   ├── battle-handler.js    # Combat logic & battle state management
│   │   ├── bot-common.js        # Shared bot setup (perf options, pacing, recovery)
│   │   ├── auto-quest-bot.js    # Repeat-quest automation
│   │   ├── quest-bot.js         # Quest farming orchestration
│   │   ├── raid-bot.js          # Raid backup assist farming
│   │   ├── daily-bot.js         # Daily quest-skip list
│   │   └── skip-bot.js          # Skill/spell skipping automation
│   │
│   ├── core/             # Core browser automation & game monitoring
│   │   ├── browser.js             # Puppeteer browser manager & launch args
│   │   ├── fingerprint.js         # Identity derivation + launch-time audit
│   │   ├── human-input.js         # Pointer movement, dwell and overshoot
│   │   ├── login-handler.js       # Account authentication
│   │   ├── network-listener.js    # Network event detection & emission
│   │   ├── page-controller.js     # DOM interaction, request filtering, turbo CSS
│   │   └── stealth-eval.js        # Evaluate-path cloaking & isolated realm
│   │
│   ├── gui/              # Electron desktop application
│   │   ├── main.js       # Electron main process entry
│   │   ├── index.js      # GUI window creation & IPC setup
│   │   ├── index.html    # GUI markup (per-profile panels)
│   │   ├── preload.cjs   # Context bridge
│   │   └── renderer.js   # Frontend UI logic
│   │
│   ├── cli/              # Command-line interface
│   │   ├── index.js      # CLI command definitions (Commander)
│   │   └── test-stealth.js   # LEGACY, see note under Stealth Mode
│   │
│   └── utils/            # Shared utilities
│       ├── config.js     # YAML config loading & environment overrides
│       ├── game-url.js   # Quest/raid URL parsing & validation
│       ├── humanizer.js  # Session pacing, delay distributions
│       ├── logger.js     # Winston logging setup & scoped loggers
│       ├── memory-watchdog.js  # Memory usage monitoring
│       ├── notifier.js   # Desktop/console notifications
│       ├── selector-health.js # Selector drift detection
│       └── random.js     # Delay & randomization utilities
│
├── config/               # Configuration files
│   ├── default.yaml      # Main bot configuration
│   ├── selectors.yaml    # Every DOM selector, grouped (see below)
│   ├── credentials.yaml  # Account login info (git-ignored)
│   └── credentials.example.yaml  # Credentials template
│
├── tests/                # Jest suites (16 files, 229 tests)
│
├── scripts/              # Local tooling; git-ignored (.gitignore: `scripts/`)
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
- DOM interaction wrapper around Puppeteer Page; clicks route through `human-input.js`
- Methods: click selectors, fill inputs, wait for elements
- `isTrackerUrl()` — request filtering, matched on **hostname, never the whole URL**.
  The earlier full-URL `includes("ads.")` matched the game's own `preloads.js`,
  `uploads.json` and `threads.js`, aborting game scripts on the game's own domain.
  `GAME_HOSTS` are excluded before any pattern runs
- `_resolveBlockedAssetTypes()` — resolves `stealth.blocked_asset_types`, with the
  legacy `block_game_assets` boolean honoured only when the list is absent
- `enableTurboCSS()` — collapses animation/transition time. The sheet is **adopted**
  via `CSSStyleSheet`, not appended, so no `<style>` element exists to enumerate,
  and dedupe keys off rule text rather than a marker attribute
- Error handling & retry logic, plus frame-detach recovery (`setRecoveryHandler`)

**NetworkListener (`network-listener.js`)**
- Monitors network responses for game API calls
- Emits events when specific responses arrive:
  - `battle:start` - Battle begins
  - `battle:result` - Battle ends with loot/rewards (also fired for daily `skip_raid` results)
  - `quest:skip_result` - Daily quest skip accepted (`ok`, `raidId`) or rejected (HTTP status)
  - `quest:skip_list` - Pro Quest List loaded: per-quest skips left, cap, open/skippable flags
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

**HumanInput (`human-input.js`)**
- `moveMouse()` — dispatches a bezier path at hardware-plausible rates. A bare
  `page.mouse.move` loop emits the whole curve inside 1-2ms; real pointers are
  OS-sampled at 60-120Hz, so points land 8-16ms apart. No curve shape fixes a rate
  no hardware produces
- `humanClick()` — mousedown→mouseup dwell of 40-120ms; zero-length presses do not
  occur in hardware
- `pointInBox()` — gaussian draw toward element centre, shared by the cached and
  uncached click paths so one "user" does not have two distinguishable habits
- Longer moves overshoot and correct back (Fitts' law); always landing dead-on is
  itself a signature
- Works on a bare Puppeteer Page so `LoginHandler` can share it with `PageController`
  without owning a second `NetworkListener`. Tunable under `stealth.input`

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

**AutoQuestBot (`auto-quest-bot.js`)**
- Repeat-quest automation built on the shared helpers in `bot-common.js`

**SkipBot (`skip-bot.js`)**
- Automated skill/spell usage during battles
- Predefined skill sequences per battle

**Shared (`bot-common.js`)**
- `applyPerformanceOptions()` — wires resource blocking and turbo CSS from either an
  explicit bot option or the `stealth.*` config fallback, and installs the frame-detach
  recovery handler. Unifies behaviour that SkipBot and AutoQuestBot previously skipped
- `pauseBetweenRuns()` — the SessionPacer hook between runs (replaced a fixed `sleep(50)`)
- `parseRewardChests()` — shared red/blue chest and gold brick parsing
- `recoverIfDetached()` — rebinds to a fresh page after a frame detach
- `checkBattleCaptcha()` — CAPTCHA detection; also tells the pacer to tighten cadence
- `createPacer()`, `computeRate()`, `averageBattleTime()` — session stats helpers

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
- Repeats each quest until it fails (`daily.repeat_until_fail`), capped per quest
- **Daily limit preflight** (`daily.check_limits`, default true). Before running,
  opens the Pro Quest List (`#quest/extra` -> `.btn-pro-list`), which fires
  `/rest/quest/skip_quest_list`. `limited_count` is the skips LEFT today and
  `max_limited_count` the cap in force; the cap is **not** a constant — a skip
  campaign raises it (commonly 1/day -> 3/day), which is why it is read live
  instead of hardcoded. Quests already spent are dropped before any navigation,
  so each costs nothing instead of a nav + click + rejected-skip popup. The
  NetworkListener event is `quest:skip_list`; if that XHR is missed, the popup
  markup is the fallback (`.onm-banner-mask` = spent, `.btn-set-quest.disable`
  with no `has-error` = not unlocked yet, e.g. Regalia Pro). Attempt cap order:
  live `limited_count` -> entry `max_attempts` (off-campaign default)
  -> `daily.max_attempts_per_quest`
- Loot tracked via the shared `parseRewardChests()` helper (red/blue chests, gold bricks)
- Logs a per-quest result table at the end of the session

### Configuration System (`src/utils/config.js`)

- Loads `config/default.yaml` on startup
- Loads game selectors from `config/selectors.yaml`; reach them with
  `config.selector('battle.attackButton')` (one selector) or
  `config.selectorGroup('battle')` (a whole group, for `page.evaluate`).
  `selector()` **throws on an unknown key** rather than returning undefined —
  a typo that resolves to undefined turns every lookup for it into a silent
  timeout, which is the exact failure selector centralization exists to catch.
  `config.get()` does **not** read selectors: `page-controller.js` used to call
  `config.get("navigation.footerReload")`, which lives in selectors.yaml, so it
  always fell through to a hardcoded literal
- Merges environment variable overrides (e.g., `QUEST_URL=...`)
- Dot-notation access: `config.get('bot.quest_url')`
- Runtime updates: `config.set('bot.quest_url', 'https://...')`

### Logging System (`src/utils/logger.js`)

- Winston-based structured logging
- Reads the `logging:` block in `config/default.yaml` (`level`, `file`, `console`).
  That block used to be dead: `logger.js` hardcoded level `info` and both transports,
  so none of the three keys did anything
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

- **random.js** - `sleep()`, `randomDelay()`, bezier/gaussian helpers used by human-input
- **humanizer.js** - Session pacing and delay distributions (see above)
- **game-url.js** - Quest/raid URL parsing and validation (`isRaidUrl()` and friends)
- **memory-watchdog.js** - RAM monitoring, process **and** renderer (see Memory Management)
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
  save_profile: true     # keep the bot's own profile dir -> warm HTTP cache
  width: 1920            # only applied when emulation.mode == 'custom'
  height: 1080           # otherwise browser.js hardcodes 600x850
  timeout: 30000

bot:
  quest_url: ""
  max_quests: 0
  battle_mode: full_auto
  honor_target: 0

stealth:
  user_agent_mode: real
  turbo_css: true
  block_resources: true        # master switch; trackers are filtered
  blocked_asset_types: [media, font]   # of the game's OWN assets; [] for trackers only
  cloak_evaluate: true
  isolated_evaluate: true
  input:                       # pointer realism, see human-input.js
    move_interval_ms: [7, 17]
    click_dwell_ms: [45, 115]
    overshoot_chance: 0.25

pacing:
  enabled: true
  micro_break_every_runs: [4, 9]
  long_break_every_runs: [35, 70]

raid:
  max_raids: 0
  refresh_interval_ms: [2500, 9000]   # resampled, never clamped
  refresh_linger_chance: 0.08

timeouts:
  loop_interval: 100     # battle loop; one CDP evaluate per iteration

daily:
  repeat_until_fail: true
  check_limits: true           # read the live per-quest skip budget first
  max_attempts_per_quest: 20   # last resort; entries carry max_attempts
  loop_list: false
  quests:
    - { id: omega_pro, name: Omega Pro, url: "https://...", enabled: true }
```

Note `browser.width` / `browser.height` above: they are read only under
`emulation.mode: custom`. With the default mode the window is 600x850 whatever the
config says.

### `config/selectors.yaml`

**Every DOM selector the bot uses.** Nothing under `src/` holds a selector
literal — a game UI change is one YAML edit rather than a hunt through five bot
modules, and `tests/selectors.test.js` fails if a literal creeps back into
`src/bot/`. Groups: `common`, `quest`, `battle`, `raid`, `daily`, `auto_quest`,
`skip`, `replicard`, `login`, `navigation`, plus `health.always_present`.

Selectors used inside `page.evaluate()` must be **passed as arguments**:
evaluated code runs in the page and cannot close over module scope. The bots
hand whole groups in (`evaluate((sel) => ..., this.selectors)`) rather than
threading them one at a time.

URL fragments (`#result`, `#quest/assist`) are **not** selectors and stay in the
code that navigates.

### Selector Drift Detection (`src/utils/selector-health.js`)

A broken selector is a quiet failure: lookups just time out, so the bot degrades
into retry loops and reports nothing. Two checks turn that into a log line:

- **Runtime tracking** — `PageController.waitForElement()` / `elementExists()`
  record every lookup's outcome. A selector looked up many times that has
  *never* matched is drift; one that matched even once is merely
  screen-specific, which is why the threshold is `hits === 0 && misses >= 10`
  rather than a single miss. Reported from `PageController.stop()`, naming the
  `selectors.yaml` key, not just the CSS string
- **Startup check** — `checkAlwaysPresentSelectors()` in `bot-common.js` probes
  the keys under `health.always_present` once per session. Only screen-agnostic
  selectors belong on that list; everything else can only be judged at runtime.
  Fire-and-forget — a stale selector is worth a warning, never a failed start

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

- `MemoryWatchdog` logs the Node/Electron process **and every registered renderer**.
  The renderer half is the point: it previously logged only `process.memoryUsage()`,
  which for a browser bot is the small half — the page's JS heap and its retained DOM
  live in another process, so the numbers could sit flat while the thing that was
  actually growing went unmeasured. `PageController` registers itself under its
  `profileId` on construction and unregisters in `stop()`; metrics come from CDP
  `Performance.getMetrics` (`JSHeapUsedSize`, `Documents`, `Nodes`, `JSEventListeners`).
  A climbing `Documents` count is the signature of a detached-document leak
- Only the Electron GUI starts the watchdog; CLI runs do not
- Listener leak detection in NetworkListener (warns if count > 20 per event)
- `PageController.triggerGC()` collects the **renderer** heap via CDP
  `HeapProfiler.collectGarbage`. It used to call `global.gc()`, which was wrong twice:
  gated on `--expose-gc`, which no npm script passes, so it was a permanent no-op in
  every real run; and even with the flag it collects Node's heap, not the page's. CDP
  reaches the renderer without putting `window.gc` in the page, which is why the
  renderer `--js-flags=--expose-gc` stays out of the launch args (`auditFingerprint`
  grades it as a leak)
- The GC call is **time-keyed, not iteration-keyed** (at most once a minute), and a
  periodic hard reload defers the next one since it has just dropped the page context.
  It was previously `iterationCount % 100`, which at a 10ms loop meant a full heap scan
  every second — not the ~10s its comment claimed
- `reloadHard()` does **not** clear the HTTP cache. The reload has already dropped the
  page context, which is what frees the retained memory; wiping the cache on top of that
  frees almost nothing and forces the whole SPA to be re-downloaded, re-parsed and
  re-decoded on the next navigation — on a path that runs on every inactivity watchdog
  and frame recovery. Periodic cache clearing still happens on the run-count schedule in
  QuestBot/RaidBot (`bot.cache_clear_interval`, default every 30 runs)

### Runtime Cost

The battle loop is the bot's hot path, and every iteration costs one CDP
`page.evaluate` for the batched DOM snapshot. That snapshot reads layout, so the
interval sets how often the renderer is forced to lay out.

- `timeouts.loop_interval` is **100ms**. At the old 10ms it forced roughly 100 layouts
  a second to service what is only a *backup* signal: turn, result and wipe all arrive
  first over the NetworkListener. Every in-loop throttle is keyed to wall-clock gaps of
  1s or more, so the interval does not interact with them
- `stealth.turbo_css` (default true) collapses animation and transition time; the game
  animates sprites continuously, even idle
- `browser.save_profile` defaults **true**, so the bot's own isolated profile directory
  survives between launches and the HTTP cache starts warm. It defaulted false, which
  meant a throwaway temp profile each launch and a full re-download, re-parse and
  re-decode of the game every start. This is the bot's directory, never the personal
  Chrome profile. The GUI checkbox ("Stay Logged In") now ships checked, and `main.js`
  only coerces the setting when the GUI actually has a value for it — `!!settings.x`
  turned an absent setting into an explicit false that overrode the config default
- Known, unmeasured levers not taken: the Electron GUI costs main + renderer processes
  that CLI mode does not; headless and `blocked_asset_types: [image, ...]` both trade
  detection signal for memory; the snapshot's `offsetWidth` reads force a layout flush
  every `loop_interval`, which `checkVisibility()` or an adaptive interval would avoid

No RSS or CPU figures are recorded here because none have been measured — the above are
structural statements about call counts, not benchmarks.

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
5. **Pointer** — `human-input.js` dispatches moves and clicks at rates a hand and an OS
   could actually produce (see its entry under Core Browser Automation)
6. **Our own markers** — the bot must not announce itself through things it injects.
   Turbo CSS used to tag its sheet `data-ganenblue-turbo`, which any page script found
   with one `querySelector`; it is now an adopted `CSSStyleSheet` with no DOM element.
   `--disable-notifications` used to be passed, which does not suppress the prompt but
   deletes the `Notification` global, leaving it undefined while
   `navigator.permissions.query` still answered `prompt` — no real Chrome disagrees with
   itself about one permission. The flag is gone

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

**Verification.** `scripts/verify-stealth.js` drives the detectors through the bot's
*real* launch path — `BrowserManager`, local Chrome, derived identity, stealth-eval — and
also checks the markers the bot injects itself. `scripts/` is git-ignored, so the script
is local-only; recreate it rather than trusting `src/cli/test-stealth.js`, which launches
a bare puppeteer with the default evasion set (including the two `default.yaml` disables)
and therefore measures a browser this bot never presents.

Last run:

| Detector | Result |
|---|---|
| `bot.sannysoft.com` | 31 pass, 0 fail |
| `browserscan.net/bot-detection` | Normal, nothing flagged |
| `creepjs.org/checker#trust` | trust 93, 100% coverage, 0 failed |
| `pixelscan.net/bot-check` | **BOT DETECTED** — see below |
| `bot-detector.rebrowser.net` | `sourceUrlLeak`, `mainWorldExecution` clean after the evaluate fixes; `runtimeEnableLeak`, `navigatorWebdriver`, `pwInitScripts`, `viewport` already green |

**Open: pixelscan `isDevtoolOpen`.** Its Webdriver (37 params), User Agent (5) and
CDP-proper groups all read Clear; this one sub-check is the only failure. Ruled out by
probe: console-inspection getter, toString-on-inspect, and `debugger` timing all negative.
Remaining suspect is window geometry — the bot runs 601x851 with a 150px outer/inner
height delta, and `browser.width`/`height` in config are **never applied**, because
`browser.js` only reads them when `emulation.mode === 'custom'` and otherwise hardcodes
600x850.

Not a gap on this version: the **Runtime.Enable CDP leak** widely written up in 2024-25
blog posts. Puppeteer 24.37 no longer triggers it (detector reports green), and the classic
`Error.stack` getter probe no longer fires on Chrome 145 — the technique is stale. Note
`rebrowser-patches` does **not** apply to puppeteer-core 24.37 (it targets <= 24.8), and
downgrading to use it would ship an even older Chromium.

Requests: `stealth.block_resources` is the master switch and defaults to **true**, so
trackers really are blocked — it previously defaulted to false, which meant no
interception was installed at all and nothing was filtered. Tracker matching is on the
**hostname**; see `isTrackerUrl()` under PageController for why full-URL matching was a
bug rather than a style preference.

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

- **Selector mismatches** - Game UI changes break CSS selectors → Update
  `selectors.yaml`. Don't guess which one: the `[Selectors]` warnings at startup
  and at `PageController.stop()` name the key that never matched (see Selector
  Drift Detection). Never fix one by inlining a literal in a bot module —
  `tests/selectors.test.js` fails on that
- **Bot detection** - Re-run the verification script (see Stealth Mode) rather than
  guessing; `src/cli/test-stealth.js` does not exercise the real launch path
- **Game assets failing to load** - Check the request filter first. Tracker matching is
  host-scoped for a reason; a path-substring match once aborted the game's own
  `preloads.js`
- **Clicks landing on the wrong element** - Turbo CSS used to set `pointer-events: none`
  on `.prt-character` / `.prt-navi-` / `.prt-battle-field`, which real dispatched
  pointer events pass straight through. Those rules are gone; if they return, this is why
- **`Notification is not defined` in an evaluate** - `stealth.isolated_evaluate` routes
  `page.evaluate` through the isolated realm, which shares the DOM but not window
  globals. Probe window globals from the main world
- **Memory leaks** - Long bot runs → read the watchdog's `[Memory] Renderer <id>` lines,
  not just the process line; a climbing `Docs` count means detached documents are being
  retained across SPA reloads. NetworkListener listener counts are the other usual cause
- **Network timeouts** - Slow connection → Increase timeout in `config/default.yaml`
- **`npx jest` fails with an import error** - Use `npm test`; the ESM flag lives there

## Testing

```bash
npm test                               # Run all Jest tests (16 suites, 229 tests)
npm test -- tests/stealth.test.js      # One suite
npm test -- --watch                    # Watch mode for TDD
```

Tests live in `tests/`, not in `__tests__/` directories beside the source. Jest runs
under `node --experimental-vm-modules` (see the `test` script) because the project is
ESM — invoking `npx jest` directly fails with "Cannot use import statement outside a
module".

Suites worth knowing:
- `tracker-matching.test.js` — pins that the game's own `preloads.js` / `uploads.json` /
  `threads.js` are never treated as trackers
- `blocked-asset-types.test.js` — the asset-type resolver, including the legacy alias and
  the explicit-empty-list case
- `human-input.test.js` — pointer rates, dwell, overshoot
- `raid-refresh-throttle.test.js` — pins the commonest refresh gap under 1%, guarding the
  resample-don't-clamp behaviour described under Session Pacing
- `daily-bot.test.js` — the skip-list and popup classifiers, and that the live
  campaign budget outranks the config `max_attempts`
- `selectors.test.js` — pins that every `config.selector()` / `selectorGroup()`
  key in `src/` resolves, that no selector literal survives in `src/bot/`, and
  the drift-detection thresholds
- `renderer-memory.test.js` — pins that `triggerGC` goes through CDP rather than
  `global.gc`, that `reloadHard` leaves the HTTP cache alone, and that one dead renderer
  does not hide the others in a watchdog sample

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
