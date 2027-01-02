// === Multi-Profile Renderer Logic ===

const profiles = ['p1', 'p2'];

// What the shared max-runs field counts, per bot mode. Modes absent here
// (auto_quest, daily) hide the field entirely — see data-modes in the template.
const MAX_RUNS_LABELS = {
    quest: 'Max Quests',
    free_quest: 'Max Quests',
    raid: 'Max Raids',
    replicard: 'Max Runs',
    xeno_replicard: 'Max Runs',
    skip: 'Max Skips'
};

const profileState = {
    p1: {
        isRunning: false,
        isPaused: false,
        pauseReason: null,
        isBrowserOpen: false,
        startTime: null,
        stats: { completed: 0, battleCount: 0, avgBattleTime: 0 },
        settings: {}
    },
    p2: {
        isRunning: false,
        isPaused: false,
        pauseReason: null,
        isBrowserOpen: false,
        startTime: null,
        stats: { completed: 0, battleCount: 0, avgBattleTime: 0 },
        settings: {}
    }
};

// === DOM Elements Cache ===
const dom = {
    global: {
        btnShowLogs: null,
        btnCloseLogs: null,
        btnClearLogs: null,
        logsPanel: null,
        // Per-profile log containers (tabbed)
        logContainers: {
            p1: null,
            p2: null,
            all: null
        },
        btnToggleP2: null,
        btnTestSound: null,
        globalStatus: null
    },
    p1: null,
    p2: null
};

// === AudioContext Singleton ===
let _audioCtx = null;
function getAudioCtx() {
    if (!_audioCtx || _audioCtx.state === 'closed') {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        _audioCtx = new AC();
    }
    if (_audioCtx.state === 'suspended') {
        _audioCtx.resume().catch(() => { });
    }
    return _audioCtx;
}

// === Log Batching ===
const _logQueue = [];
let _logFlushPending = false;
function _flushLogs() {
    _logFlushPending = false;
    if (_logQueue.length === 0) return;

    // Swap the queue so new logs can accumulate while we render
    const batch = _logQueue.splice(0, _logQueue.length);

    for (const { profileContainer, allContainer, entryHTML, level } of batch) {
        _appendEntry(profileContainer, entryHTML, level);
        _appendEntry(allContainer, entryHTML, level);
    }

    if (window.updateScrollButton) window.updateScrollButton();
}

function _appendEntry(container, entryHTML, level) {
    if (!container) return;
    const entry = document.createElement('div');
    entry.className = `log-entry log-level-${level}`;
    entry.innerHTML = entryHTML;
    container.appendChild(entry);

    // Auto-scroll only if panel is visible and this is the active tab
    const panel = dom.global.logsPanel;
    if (panel && !panel.classList.contains('hidden') &&
        container === dom.global.logContainers[window.activeLogTab]) {
        container.scrollTop = container.scrollHeight;
    }

    // Memory Guard: cap at 300 entries per container
    if (container.children.length > 300) {
        container.removeChild(container.firstChild);
    }
}

// === Settings Debounce ===
const _saveTimers = {};
function debouncedSave(pid) {
    clearTimeout(_saveTimers[pid]);
    _saveTimers[pid] = setTimeout(() => saveProfileSettings(pid), 500);
}

// Both profile columns come from one <template>. Keeping a single copy of the
// markup means a control added once shows up for every profile, and the two
// columns can't drift apart.
function buildProfileColumns() {
    const tpl = document.getElementById('tpl-profile-column');
    const host = document.querySelector('.split-view');
    if (!tpl || !host) return;

    profiles.forEach((pid, i) => {
        const markup = tpl.innerHTML
            .replace(/__PID__/g, pid)
            .replace(/__NUM__/g, String(i + 1));
        const holder = document.createElement('div');
        holder.innerHTML = markup;
        host.appendChild(holder.firstElementChild);
    });
}

// Populate DOM cache — called after DOMContentLoaded
function initDomCache() {
    dom.global.btnShowLogs = document.getElementById('btn-show-logs');
    dom.global.btnCloseLogs = document.getElementById('btn-close-logs');
    dom.global.btnClearLogs = document.getElementById('btn-clear-logs');
    dom.global.logsPanel = document.getElementById('logs-panel');
    dom.global.btnToggleP2 = document.getElementById('btn-toggle-p2');
    dom.global.btnTestSound = document.getElementById('btn-test-sound');
    dom.global.globalStatus = document.getElementById('global-status');
    dom.p1 = getProfileElements('p1');
    dom.p2 = getProfileElements('p2');
}

function getProfileElements(pid) {
    return {
        // Name Input
        nameInput: document.getElementById(`profile-name-${pid}`),
        // Buttons
        btnLaunch: document.getElementById(`btn-launch-${pid}`),
        btnStart: document.getElementById(`btn-start-${pid}`),
        btnStop: document.getElementById(`btn-stop-${pid}`),
        btnHint: document.getElementById(`btn-hint-${pid}`),
        statusBadge: document.getElementById(`status-badge-${pid}`),
        // Settings
        mode: document.getElementById(`bot-mode-${pid}`),
        questUrl: document.getElementById(`quest-url-${pid}`),
        questUrlError: document.getElementById(`quest-url-error-${pid}`),
        replicardUrl: document.getElementById(`replicard-url-${pid}`),
        replicardUrlError: document.getElementById(`replicard-url-error-${pid}`),
        honorTarget: document.getElementById(`honor-target-${pid}`),
        raidTarget: document.getElementById(`raid-target-${pid}`),
        maxRuns: document.getElementById(`max-runs-${pid}`),
        maxRunsLabel: document.getElementById(`max-runs-label-${pid}`),
        // Daily (Quest Skip)
        dailyList: document.getElementById(`daily-list-${pid}`),
        dailyError: document.getElementById(`daily-error-${pid}`),
        dailyRepeat: document.getElementById(`daily-repeat-${pid}`),
        // Zone (Xeno)
        zone: document.getElementById(`zone-${pid}`),
        battleMode: document.getElementById(`battle-mode-${pid}`),
        // Browser Settings
        browserType: document.getElementById(`browser-type-${pid}`),
        disableSandbox: document.getElementById(`disable-sandbox-${pid}`),
        saveProfile: document.getElementById(`save-profile-${pid}`),
        // Stats
        statCompleted: document.getElementById(`completed-runs-${pid}`),
        statAvgBattle: document.getElementById(`avg-battle-${pid}`),
        statAvgTurns: document.getElementById(`avg-turns-${pid}`),
        statLastBattle: document.getElementById(`stat-last-battle-${pid}`),
        statRunTimer: document.getElementById(`run-timer-${pid}`),
        statsState: document.getElementById(`stats-state-${pid}`),
        statRunRate: document.getElementById(`run-rate-${pid}`),
        statRedChests: document.getElementById(`stat-red-chests-${pid}`),
        statBlueChests: document.getElementById(`stat-blue-chests-${pid}`),
        statGoldBricks: document.getElementById(`stat-gold-bricks-${pid}`),
        // Credentials
        email: document.getElementById(`mobage-email-${pid}`),
        emailError: document.getElementById(`mobage-email-error-${pid}`),
        password: document.getElementById(`mobage-password-${pid}`),
        passwordError: document.getElementById(`mobage-password-error-${pid}`),
        discordWebhook: document.getElementById(`discord-webhook-${pid}`),
        btnSaveCreds: document.getElementById(`btn-save-credentials-${pid}`),
        // Phase 11: Performance
        turboMode: document.getElementById(`turbo-mode-${pid}`)
    };
}

// === Initialization ===
document.addEventListener('DOMContentLoaded', async () => {
    buildProfileColumns();
    initDomCache();

    // Apply mode visibility before the first await below. The template ships
    // every field unhidden, so without this pass they all flash on screen while
    // the daily-quest IPC and saved settings load.
    for (const pid of profiles) updateFormVisibility(pid);

    // Load Settings & Credentials
    loadGlobalSettings();

    for (const pid of profiles) {
        await renderDailyQuests(pid);
        await loadProfileSettings(pid);
        await loadCredentials(pid);
        setupProfileListeners(pid);
        updateProfileUI(pid);
    }

    setupGlobalListeners();
    setSingleProfile(true);

    // Initialize per-profile log containers after DOM is ready
    dom.global.logContainers.p1 = document.getElementById('log-container-p1');
    dom.global.logContainers.p2 = document.getElementById('log-container-p2');
    dom.global.logContainers.all = document.getElementById('log-container-all');

    // Client-side run timer — ticks every second so the timer is always live
    // without waiting for IPC updates from the main process. It is started and
    // stopped by syncRunTimer() rather than left running for the life of the
    // window: an idle launcher woke the renderer once a second to walk two
    // profiles and touch nothing.
    document.addEventListener('visibilitychange', () => {
        document.body.classList.toggle('app-hidden', document.hidden);
        syncRunTimer();
    });
    document.body.classList.toggle('app-hidden', document.hidden);

    _runTimerTick = () => {
        for (const pid of profiles) {
            const s = profileState[pid];
            if (!s.isRunning || !s.startTime) continue;
            const diff = Date.now() - s.startTime;
            const seconds = Math.floor(diff / 1000);
            const h = Math.floor(seconds / 3600);
            const m = Math.floor((seconds % 3600) / 60);
            const sc = seconds % 60;
            const timerEl = dom[pid] && dom[pid].statRunTimer;
            if (timerEl) {
                timerEl.textContent = `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${sc.toString().padStart(2, '0')}`;
            }
        }
    };

    syncRunTimer();
});

// Run the one-second timer only when it has something to show: at least one
// profile running and the window actually visible. On resume the next tick
// recomputes from startTime, so a paused interval loses nothing.
let _runTimer = null;
let _runTimerTick = null;

function syncRunTimer() {
    const wanted = !document.hidden &&
        profiles.some((pid) => profileState[pid].isRunning && profileState[pid].startTime);

    if (wanted && !_runTimer && _runTimerTick) {
        _runTimerTick();
        _runTimer = setInterval(_runTimerTick, 1000);
    } else if (!wanted && _runTimer) {
        clearInterval(_runTimer);
        _runTimer = null;
    }
}

// === Daily Mode ===

// Builds the daily quest checkbox list from config/default.yaml (via IPC).
async function renderDailyQuests(pid) {
    const els = dom[pid];
    if (!els || !els.dailyList) return;

    const res = await window.electronAPI.getDailyQuests().catch(() => null);
    const quests = res && res.success ? res.quests : [];

    els.dailyList.innerHTML = '';
    for (const q of quests) {
        const label = document.createElement('label');
        label.className = 'checkbox-container mt-xs';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.id = `daily-q-${pid}-${q.id}`;
        input.dataset.questId = q.id;
        input.checked = q.enabled;
        const span = document.createElement('span');
        span.textContent = q.name;
        label.appendChild(input);
        label.appendChild(span);
        els.dailyList.appendChild(label);

        input.addEventListener('change', () => {
            debouncedSave(pid);
            // Ticking a quest clears the "select at least one" error.
            if (getSelectedDailyQuests(pid).length > 0) {
                setFieldError(null, els.dailyError, '');
            }
        });
    }
}

function getSelectedDailyQuests(pid) {
    const els = dom[pid];
    if (!els || !els.dailyList) return [];
    return Array.from(els.dailyList.querySelectorAll('input[type="checkbox"]'))
        .filter((cb) => cb.checked)
        .map((cb) => cb.dataset.questId);
}

function applyDailySelection(pid, selected) {
    const els = dom[pid];
    if (!els || !els.dailyList || !Array.isArray(selected)) return;
    const wanted = new Set(selected);
    els.dailyList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = wanted.has(cb.dataset.questId);
    });
}

// === Validation ===
//
// Every field problem is reported the same way: marked red with a message
// beside the input it belongs to. Toasts are reserved for async/system events,
// where there is no field to point at.

const GBF_HOST = 'game.granbluefantasy.jp';

function setFieldError(input, errorEl, message) {
    if (errorEl) {
        if (message) errorEl.textContent = message;
        errorEl.classList.toggle('show', Boolean(message));
    }
    if (input) input.classList.toggle('input-error', Boolean(message));
}

function checkUrlField(input, errorEl, required) {
    const url = input.value.trim();
    let message = '';
    if (!url) {
        if (required) message = 'Required';
    } else if (!url.includes(GBF_HOST)) {
        message = `Must be a ${GBF_HOST} link`;
    }
    setFieldError(input, errorEl, message);
    return !message;
}

// Returns the element to send the user to, or null when the profile is valid.
function validateStart(pid) {
    const els = dom[pid];
    const mode = els.mode.value;
    const needsQuestUrl = mode === 'quest' || mode === 'free_quest';
    const needsReplicardUrl = mode === 'replicard' || mode === 'xeno_replicard';

    const questOk = checkUrlField(els.questUrl, els.questUrlError, needsQuestUrl);
    const replicardOk = checkUrlField(els.replicardUrl, els.replicardUrlError, needsReplicardUrl);

    const noDailyPicked = mode === 'daily' && getSelectedDailyQuests(pid).length === 0;
    setFieldError(null, els.dailyError, noDailyPicked ? 'Select at least one quest' : '');

    if (needsQuestUrl && !questOk) return els.questUrl;
    if (needsReplicardUrl && !replicardOk) return els.replicardUrl;
    if (noDailyPicked) return els.dailyList;
    return null;
}

// === Profile Logic ===

function setupProfileListeners(pid) {
    const els = dom[pid];

    // Launch Browser
    els.btnLaunch.addEventListener('click', async () => {
        if (profileState[pid].isBrowserOpen) {
            const name = els.nameInput ? els.nameInput.value.trim() : pid;
            const ok = await confirmDialog(
                profileState[pid].isRunning
                    ? `${name} is still running. Close its browser and stop the bot?`
                    : `Close the browser for ${name}?`,
                'Close Browser'
            );
            if (!ok) return;
            setLoading(els.btnLaunch, true, '⏳');
            await window.electronAPI.closeBrowser(pid);
            profileState[pid].isBrowserOpen = false;
            profileState[pid].isRunning = false;
            log(pid, 'Browser closed', 'info');
            setLoading(els.btnLaunch, false);
        } else {
            setLoading(els.btnLaunch, true, '⏳');
            const browserType = els.browserType ? els.browserType.value : 'chromium';
            const settings = {
                disable_sandbox: els.disableSandbox ? els.disableSandbox.checked : false,
                save_profile: els.saveProfile ? els.saveProfile.checked : false
            };

            const res = await window.electronAPI.launchBrowser(pid, browserType, settings);
            setLoading(els.btnLaunch, false);
            if (res.success) {
                profileState[pid].isBrowserOpen = true;
                log(pid, `Browser open (${browserType})`, 'success');
            } else {
                log(pid, `Could not open the browser: ${res.message}`, 'error');
            }
        }
        updateProfileUI(pid);
    });

    // Start Bot
    els.btnStart.addEventListener('click', async () => {
        // Get checkbox element dynamically to avoid null reference on init
        const blockResourcesEl = document.getElementById(`block-resources-${pid}`);
        if (blockResourcesEl) {
            const blockResources = blockResourcesEl.checked;
            log(pid, blockResources ? 'Request filtering on — trackers blocked' : 'Request filtering off — nothing blocked', blockResources ? 'success' : 'info');
        } else {
            log(pid, 'Could not read the Block Trackers setting — filtering stays off', 'warn');
        }

        const settings = {
            botMode: els.mode.value,
            questUrl: els.questUrl.value.trim(),
            maxRuns: els.maxRuns.value,
            battleMode: els.battleMode.value,
            honorTarget: els.honorTarget.value,
            raidTargetUser: els.raidTarget ? els.raidTarget.value.trim() : '',
            zoneId: els.zone ? els.zone.value : null,
            blockResources: blockResourcesEl ? blockResourcesEl.checked : false,
            fastRefresh: document.getElementById(`fast-refresh-${pid}`)?.checked || false,
            refreshOnStart: document.getElementById(`refresh-on-start-${pid}`)?.checked ?? true,
            summonRefresh: document.getElementById(`summon-refresh-${pid}`)?.checked ?? true,
            skillRefresh: document.getElementById(`skill-refresh-${pid}`)?.checked ?? false,
            turboMode: els.turboMode ? els.turboMode.checked : false,
            preBattleAutoAttack: document.getElementById(`pre-battle-auto-${pid}`)?.checked || false,
            dailyQuests: getSelectedDailyQuests(pid),
            dailyRepeat: els.dailyRepeat ? els.dailyRepeat.checked : true
        };

        const invalid = validateStart(pid);
        if (invalid) {
            invalid.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            if (invalid.focus) invalid.focus();
            return;
        }

        // Differentiate URL sent to main process
        if (settings.botMode === 'replicard' || settings.botMode === 'xeno_replicard') {
            settings.questUrl = els.replicardUrl.value.trim();
        }

        profileState[pid].isRunning = true;
        profileState[pid].startTime = Date.now();
        updateProfileUI(pid);
        log(pid, 'Starting…', 'info');

        const res = await window.electronAPI.startBot(pid, settings);
        if (!res.success) {
            profileState[pid].isRunning = false;
            updateProfileUI(pid);
            log(pid, `Could not start: ${res.message}`, 'error');
        }
    });

    // Stop / Resume Bot
    els.btnStop.addEventListener('click', async () => {
        if (profileState[pid].isPaused) {
            await window.electronAPI.resumeBot(pid);
            profileState[pid].isPaused = false;
            profileState[pid].pauseReason = null;
            updateProfileUI(pid);
            log(pid, 'Bot resumed', 'info');
        } else {
            await window.electronAPI.stopBot(pid);
            profileState[pid].isRunning = false;
            profileState[pid].isPaused = false;
            profileState[pid].pauseReason = null;
            updateProfileUI(pid);
            log(pid, 'Bot stopped', 'warn');
        }
    });



    // Save Credentials
    els.btnSaveCreds.addEventListener('click', async () => {
        const email = els.email.value.trim();
        const password = els.password.value;
        const discordWebhook = els.discordWebhook ? els.discordWebhook.value.trim() : '';

        setFieldError(els.email, els.emailError, email ? '' : 'Required');
        setFieldError(els.password, els.passwordError, password ? '' : 'Required');
        if (!email || !password) {
            (email ? els.password : els.email).focus();
            return;
        }

        await window.electronAPI.saveCredentials(pid, { email, password, discordWebhook });
        log(pid, 'Credentials saved', 'success');
        showToast('Credentials saved', 'success');
    });

    // Clear the required-field marks as soon as the user types.
    els.email.addEventListener('input', () => setFieldError(els.email, els.emailError, ''));
    els.password.addEventListener('input', () => setFieldError(els.password, els.passwordError, ''));

    // Settings Change (Auto-Save)
    // Auto-save settings on change
    const inputs = [
        els.nameInput,
        els.mode, els.questUrl, els.maxRuns, els.battleMode, els.honorTarget, els.raidTarget,
        els.zone,
        els.browserType, els.disableSandbox, els.saveProfile,
        document.getElementById(`block-resources-${pid}`),
        document.getElementById(`fast-refresh-${pid}`),
        document.getElementById(`refresh-on-start-${pid}`),
        document.getElementById(`summon-refresh-${pid}`),
        document.getElementById(`skill-refresh-${pid}`),
        document.getElementById(`turbo-mode-${pid}`),
        document.getElementById(`pre-battle-auto-${pid}`),
        els.dailyRepeat,
        els.replicardUrl
    ];
    inputs.forEach(input => {
        if (input) {
            input.addEventListener('change', () => {
                debouncedSave(pid);
                updateFormVisibility(pid);
            });
        }
    });

    // Live URL feedback. Empty is not flagged while typing — only on Start,
    // where validateStart() knows which field the current mode requires.
    els.questUrl.addEventListener('input', () => {
        checkUrlField(els.questUrl, els.questUrlError, false);
    });

    els.replicardUrl.addEventListener('input', () => {
        checkUrlField(els.replicardUrl, els.replicardUrlError, false);
    });
}

function updateProfileUI(pid) {
    const s = profileState[pid];
    const els = dom[pid];

    // Every run-state change lands here, so this is the one place the timer
    // has to be re-evaluated from.
    syncRunTimer();

    // Status Badge — a pause is not always a CAPTCHA, so show what the bot
    // actually reported and fall back to a neutral label.
    const state = s.isPaused ? 'Paused' : (s.isRunning ? 'Running' : 'Stopped');
    els.statusBadge.textContent = s.isPaused ? (s.pauseReason || 'Paused') : state;
    els.statusBadge.className = `status-badge status-${state}`;
    els.statusBadge.title = s.isPaused && s.pauseReason
        ? `Paused: ${s.pauseReason}`
        : state;

    // Buttons
    els.btnLaunch.textContent = s.isBrowserOpen ? '❌' : '🌐';
    els.btnLaunch.title = s.isBrowserOpen ? 'Close Browser' : 'Open Browser';
    els.btnStart.disabled = s.isRunning || !s.isBrowserOpen;
    els.btnStop.disabled = !s.isRunning;

    // A greyed-out Start with no explanation reads as broken — say why.
    if (s.isRunning) {
        els.btnStart.title = 'Already running';
    } else if (!s.isBrowserOpen) {
        els.btnStart.title = 'Open the browser first';
    } else {
        els.btnStart.title = 'Start farming';
    }
    if (els.btnHint) els.btnHint.hidden = s.isBrowserOpen || s.isRunning;

    // Status updates stop arriving once the bot stops, so refresh the
    // live/last-session label here too.
    updateStatsState(pid);
    
    // Toggle Stop/Resume icon
    if (s.isPaused) {
        els.btnStop.classList.add('btn-resume');
        els.btnStop.title = 'Resume';
    } else {
        els.btnStop.classList.remove('btn-resume');
        els.btnStop.title = 'Stop';
    }

    // Form Visibility
    updateFormVisibility(pid);
}

function updateFormVisibility(pid) {
    const els = dom[pid];
    const mode = els.mode.value;
    const col = document.getElementById(`col-${pid}`);
    if (!col) return;

    // Which modes a field belongs to is declared in the template's data-modes
    // attribute. Adding a bot mode means editing markup, not this function.
    // (Auto Quest, Skip and Daily have no battle mode; Auto Quest and Daily run
    // until stopped / until the list is exhausted, so no max-runs field either.)
    col.querySelectorAll('[data-modes]').forEach(el => {
        el.hidden = !el.dataset.modes.split(/\s+/).includes(mode);
    });

    if (els.maxRunsLabel) {
        els.maxRunsLabel.textContent = MAX_RUNS_LABELS[mode] || 'Max Runs';
    }
}

function updateStatsDisplay(pid) {
    const s = profileState[pid].stats;
    const els = dom[pid];

    if (!s) return;

    // Completed
    els.statCompleted.textContent = s.completed || 0;

    // Avg Battle Time
    if (s.avgBattleTime > 0) {
        const secs = Math.floor(s.avgBattleTime / 1000);
        const m = Math.floor(secs / 60);
        const sc = secs % 60;
        els.statAvgBattle.textContent = `${m}:${sc.toString().padStart(2, '0')}`;
    } else {
        els.statAvgBattle.textContent = '--:--';
    }

    // Avg Turns
    els.statAvgTurns.textContent = s.avgTurns || '-.-';

    // Last Battle Time
    if (s.lastBattleTime > 0) {
        const secs = Math.floor(s.lastBattleTime / 1000);
        const m = Math.floor(secs / 60);
        const sc = secs % 60;
        const timeStr = `${m}:${sc.toString().padStart(2, '0')}`;
        if (els.statLastBattle) els.statLastBattle.textContent = timeStr;
    } else {
        if (els.statLastBattle) els.statLastBattle.textContent = '--:--';
    }

    // Timer & Rate
    const startTime = profileState[pid].startTime;
    if (startTime && profileState[pid].isRunning) {
        const diff = Date.now() - startTime;
        const seconds = Math.floor(diff / 1000);
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const sc = seconds % 60;
        els.statRunTimer.textContent = `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${sc.toString().padStart(2, '0')}`;

        // Rate
        if (s.rate) {
            els.statRunRate.textContent = s.rate;
        } else {
            els.statRunRate.textContent = '0.0/h';
        }
    }
    // When stopped the numbers stay put on purpose — they are the last
    // session's result. The header below says so, rather than leaving a frozen
    // timer looking like a hung bot.

    // Chest counters (raid mode only — always update when data present)
    if (els.statRedChests) els.statRedChests.textContent = s.redChests ?? 0;
    if (els.statBlueChests) els.statBlueChests.textContent = s.blueChests ?? 0;
    if (els.statGoldBricks) els.statGoldBricks.textContent = s.goldBricks ?? 0;

    updateStatsState(pid);
}

// Labels the stats block as live, paused, or a finished session's leftovers.
function updateStatsState(pid) {
    const el = dom[pid].statsState;
    if (!el) return;

    const p = profileState[pid];
    const hasData = Boolean(p.startTime) || (p.stats && p.stats.completed > 0);

    let label = 'Idle';
    let cls = '';
    if (p.isPaused) {
        label = 'Paused';
        cls = 'is-paused';
    } else if (p.isRunning) {
        label = 'Live';
        cls = 'is-live';
    } else if (hasData) {
        label = 'Last session';
        cls = 'is-past';
    }

    el.textContent = label;
    el.className = `stats-state ${cls}`.trim();
}

// === Global / Shared Logic ===

// The logs dock shares vertical space with the profile columns, so its
// open/closed state is worth remembering between sessions.
function setLogsVisible(visible) {
    const panel = dom.global.logsPanel;
    const btn = dom.global.btnShowLogs;

    panel.classList.toggle('hidden', !visible);
    // 📜 = Scroll (Show), ✕ = Close (Hide)
    btn.textContent = visible ? '✕' : '📜';
    btn.title = visible ? 'Hide Logs' : 'Show Logs';
    localStorage.setItem('logs_open', visible ? '1' : '0');

    // Window may have shrunk while closed — re-clamp before it takes space.
    if (visible && window.applyLogsHeight) window.applyLogsHeight();
}

// Single-profile is the startup view: most runs use p1 only, and the dual
// layout at 520px wastes half the window on an idle column. `resize` is false
// on the initial call so the window keeps whatever size it was restored at.
//
// Column count lives in the `single-profile` class, not an inline style — an
// inline value would beat the narrow-window media query.
function setSingleProfile(single, resize = false) {
    const splitView = document.querySelector('.split-view');
    const colP2 = document.getElementById('col-p2');
    const title = document.querySelector('.header h1');
    if (!splitView || !colP2) return;

    colP2.style.display = single ? 'none' : 'flex';
    splitView.classList.toggle('single-profile', single);
    if (title) title.style.display = single ? 'none' : 'block';

    if (dom.global.btnToggleP2) {
        dom.global.btnToggleP2.textContent = '👁️';
        dom.global.btnToggleP2.title = single ? 'Show Profile 2' : 'Hide Profile 2';
    }

    if (resize) window.electronAPI.resizeWindow(single ? 280 : 520, null);
}

function setupGlobalListeners() {
    dom.global.btnShowLogs.addEventListener('click', () => {
        setLogsVisible(dom.global.logsPanel.classList.contains('hidden'));
    });

    dom.global.btnCloseLogs.addEventListener('click', () => setLogsVisible(false));

    dom.global.btnClearLogs.addEventListener('click', () => {
        const activeTab = window.activeLogTab || 'p1';
        // Clear the active profile tab
        const activeContainer = dom.global.logContainers[activeTab];
        if (activeContainer) activeContainer.innerHTML = '';
        // Also clear the 'all' tab since it mirrors everything
        if (activeTab !== 'all' && dom.global.logContainers.all) {
            dom.global.logContainers.all.innerHTML = '';
        }
    });

    // Hide/Show P2
    if (dom.global.btnToggleP2) {
        dom.global.btnToggleP2.addEventListener('click', () => {
            const single = document.getElementById('col-p2').style.display === 'none';
            setSingleProfile(!single, true);
        });
    }

    // Test Sound Button
    dom.global.btnTestSound.addEventListener('click', () => {
        playAlertSound();
    });

}

// === Logging System ===

function log(pid, message, level = 'info') {
    const time = new Date().toLocaleTimeString();
    const tagColor = pid === 'p1' ? 'var(--accent-blue)' : pid === 'p2' ? 'var(--accent-red)' : 'var(--text-secondary)';

    let coloredMessage = message.replace(/\[([^\]]+)\]/g, (match, tag) => {
        const lowerTag = tag.trim().toLowerCase();
        const tagClass = lowerTag.split(' ')[0];
        return `<span class="log-tag log-tag-${tagClass}">[${tag}]</span>`;
    });

    const profileLabel = pid !== 'sys' ? `<span class="log-tag" style="color: ${tagColor}">${pid.toUpperCase()}</span>` : '';
    const entryHTML = `<span class="log-time">${time}</span>${profileLabel}<span class="log-message">${coloredMessage}</span>`;

    // Resolve containers
    const targetPid = (pid === 'p1' || pid === 'p2') ? pid : 'p1';
    const profileContainer = dom.global.logContainers[targetPid];
    const allContainer = dom.global.logContainers.all;

    // Queue for batched RAF rendering — eliminates per-message layout thrash
    _logQueue.push({ profileContainer, allContainer, entryHTML, level });
    if (!_logFlushPending) {
        _logFlushPending = true;
        requestAnimationFrame(_flushLogs);
    }
}

// === IPC Event Handlers ===

if (window.electronAPI) {
    window.electronAPI.onLogUpdate((data) => {
        // data = { level, message, ... }
        let pid = 'sys';
        let msg = data.message;

        // Profile detection (check explicit ID first, then scan message)
        if (data.profileId && (data.profileId === 'p1' || data.profileId === 'p2')) {
            pid = data.profileId;
        } else if (msg.match(/\[p1\]/i) || msg.match(/\[bot\]\s*\[p1\]/i)) {
            pid = 'p1';
        } else if (msg.match(/\[p2\]/i) || msg.match(/\[bot\]\s*\[p2\]/i)) {
            pid = 'p2';
        }

        // Strip redundant [P1]/[P2] from the message body — the tab label already shows the profile
        msg = msg.replace(/^\[P[12]\]\s*/i, '').replace(/\[P[12]\]\s*/gi, '').trim();

        log(pid, msg, data.level);
    });

    const _statusUpdatePending = { p1: false, p2: false };

    function _flushStatusUpdate(pid) {
        _statusUpdatePending[pid] = false;
        updateStatsDisplay(pid);
        updateProfileUI(pid);
    }

    window.electronAPI.onStatusUpdate((data) => {
        // data = { profileId, status, stats }
        const pid = data.profileId;
        if (profileState[pid]) {
            if (data.status === 'Stopped' || data.status === 'Error') {
                profileState[pid].isRunning = false;
                profileState[pid].isPaused = false;
                profileState[pid].pauseReason = null;
            } else if (data.status === 'Paused') {
                profileState[pid].isRunning = true;
                profileState[pid].isPaused = true;
                // Why we paused comes from the bot; don't assume CAPTCHA.
                profileState[pid].pauseReason = (data.stats && data.stats.pauseReason) || null;
            } else if (data.status === 'Running') {
                profileState[pid].isRunning = true;
                profileState[pid].isPaused = false;
                profileState[pid].pauseReason = null;
            }

            // Update stats if provided
            if (data.stats) {
                const s = data.stats;
                profileState[pid].stats = {
                    completed: s.completedQuests || s.raidsCompleted || 0,
                    battleCount: s.battleCount || 0,
                    avgBattleTime: s.avgBattleTime || 0,
                    avgTurns: s.avgTurns || 0,
                    lastBattleTime: s.lastBattleTime || 0,
                    startTime: s.startTime,
                    rate: s.rate,
                    redChests: s.redChests || 0,
                    blueChests: s.blueChests || 0,
                    goldBricks: s.goldBricks || 0,
                };

                if (s.duration) {
                    const timerEl = document.getElementById(`run-timer-${pid}`);
                    if (timerEl) timerEl.textContent = s.duration;
                }
            }

            // Throttle UI rendering
            if (!_statusUpdatePending[pid]) {
                _statusUpdatePending[pid] = true;
                requestAnimationFrame(() => _flushStatusUpdate(pid));
            }
        }
    });

    // Sound (if supported)
    window.electronAPI.onPlaySound && window.electronAPI.onPlaySound(() => {
        playAlertSound();
    });

    // Phase 11: Memory Stats Update
    window.electronAPI.onMemoryUpdate && window.electronAPI.onMemoryUpdate((stats) => {
        const memEl = document.getElementById('memory-stats');
        if (memEl) {
            memEl.textContent = `Memory: Heap ${stats.heapUsed}/${stats.heapTotal} | RSS ${stats.rss} | Ext ${stats.external}`;
            if (parseFloat(stats.heapUsed) > 400) {
                memEl.style.color = 'var(--accent-red)';
            } else {
                memEl.style.color = 'var(--text-secondary)';
            }
        }
    });
}

let _lastSoundTime = 0;
function playAlertSound() {
    if (Date.now() - _lastSoundTime < 2000) return;
    _lastSoundTime = Date.now();

    try {
        // Reuse singleton AudioContext — creating a new one on every call leaks memory
        const ctx = getAudioCtx();
        if (!ctx) return;

        const oscillator = ctx.createOscillator();
        const gainNode = ctx.createGain();

        oscillator.connect(gainNode);
        gainNode.connect(ctx.destination);

        // Alert pattern: Pleasant "Rising Sweep" ping
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(440, ctx.currentTime); // A4
        oscillator.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.3); // A5

        // Envelope: Snappy attack, smooth decay
        gainNode.gain.setValueAtTime(0, ctx.currentTime);
        gainNode.gain.linearRampToValueAtTime(0.2, ctx.currentTime + 0.05);
        gainNode.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);

        oscillator.start();
        oscillator.stop(ctx.currentTime + 0.3);
    } catch (e) {
        console.error('Failed to play sound:', e);
    }
}

// === Persistence ===

function loadGlobalSettings() {
    setLogsVisible(localStorage.getItem('logs_open') === '1');
}

async function loadProfileSettings(pid) {
    const saved = localStorage.getItem(`settings_${pid}`);
    if (saved) {
        const s = JSON.parse(saved);
        profileState[pid].settings = s;
        // Apply to DOM
        const els = dom[pid];
        if (s.profileName && els.nameInput) els.nameInput.value = s.profileName; // Restore Name
        if (s.botMode) els.mode.value = s.botMode;
        if (s.questUrl) els.questUrl.value = s.questUrl;
        if (s.replicardUrl && els.replicardUrl) els.replicardUrl.value = s.replicardUrl;
        if (s.maxRuns) els.maxRuns.value = s.maxRuns;
        if (s.battleMode) els.battleMode.value = s.battleMode;
        if (s.honorTarget !== undefined && els.honorTarget) els.honorTarget.value = s.honorTarget;
        if (s.raidTarget && els.raidTarget) els.raidTarget.value = s.raidTarget;
        if (s.zoneId && els.zone) els.zone.value = s.zoneId;
        // Browser Settings
        if (s.browserType && els.browserType) els.browserType.value = s.browserType;
        if (s.disableSandbox !== undefined && els.disableSandbox) els.disableSandbox.checked = s.disableSandbox;
        if (s.saveProfile !== undefined && els.saveProfile) els.saveProfile.checked = s.saveProfile;
        if (s.fastRefresh !== undefined) {
            const frEl = document.getElementById(`fast-refresh-${pid}`);
            if (frEl) frEl.checked = s.fastRefresh;
        }
        if (s.refreshOnStart !== undefined) {
            const rsEl = document.getElementById(`refresh-on-start-${pid}`);
            if (rsEl) rsEl.checked = s.refreshOnStart;
        }
        if (s.summonRefresh !== undefined) {
            const srEl = document.getElementById(`summon-refresh-${pid}`);
            if (srEl) srEl.checked = s.summonRefresh;
        }
        if (s.skillRefresh !== undefined) {
            const skrEl = document.getElementById(`skill-refresh-${pid}`);
            if (skrEl) skrEl.checked = s.skillRefresh;
        }
        if (s.blockResources !== undefined) {
            const brEl = document.getElementById(`block-resources-${pid}`);
            if (brEl) brEl.checked = s.blockResources;
        }
        if (s.turboMode !== undefined && els.turboMode) els.turboMode.checked = s.turboMode;
        if (s.preBattleAutoAttack !== undefined) {
            const pbaEl = document.getElementById(`pre-battle-auto-${pid}`);
            if (pbaEl) pbaEl.checked = s.preBattleAutoAttack;
        }
        if (Array.isArray(s.dailyQuests)) applyDailySelection(pid, s.dailyQuests);
        if (s.dailyRepeat !== undefined && els.dailyRepeat) els.dailyRepeat.checked = s.dailyRepeat;
    }
}

function saveProfileSettings(pid) {
    const els = dom[pid];
    const s = {
        profileName: els.nameInput ? els.nameInput.value : `Profile ${pid === 'p1' ? '1' : '2'}`,
        botMode: els.mode.value,
        questUrl: els.questUrl.value,
        replicardUrl: els.replicardUrl ? els.replicardUrl.value : '',
        maxRuns: els.maxRuns.value,
        battleMode: els.battleMode.value,
        honorTarget: els.honorTarget ? els.honorTarget.value : '0',
        raidTarget: els.raidTarget ? els.raidTarget.value : '',
        zoneId: els.zone ? els.zone.value : null,
        // Browser Settings
        browserType: els.browserType ? els.browserType.value : 'chromium',
        disableSandbox: els.disableSandbox ? els.disableSandbox.checked : false,
        saveProfile: els.saveProfile ? els.saveProfile.checked : false,
        blockResources: document.getElementById(`block-resources-${pid}`)?.checked || false,
        fastRefresh: document.getElementById(`fast-refresh-${pid}`)?.checked || false,
        refreshOnStart: document.getElementById(`refresh-on-start-${pid}`)?.checked ?? true,
        summonRefresh: document.getElementById(`summon-refresh-${pid}`)?.checked ?? true,
        skillRefresh: document.getElementById(`skill-refresh-${pid}`)?.checked ?? false,
        turboMode: document.getElementById(`turbo-mode-${pid}`)?.checked || false,
        preBattleAutoAttack: document.getElementById(`pre-battle-auto-${pid}`)?.checked || false,
        dailyQuests: getSelectedDailyQuests(pid),
        dailyRepeat: els.dailyRepeat ? els.dailyRepeat.checked : true
    };
    localStorage.setItem(`settings_${pid}`, JSON.stringify(s));
}

async function loadCredentials(pid) {
    const res = await window.electronAPI.loadCredentials(pid);
    if (res.success && res.credentials) {
        // pid is 'p1' or 'p2'
        dom[pid].email.value = res.credentials.email || '';
        dom[pid].password.value = res.credentials.password || '';
        if (dom[pid].discordWebhook) {
            dom[pid].discordWebhook.value = res.credentials.discord_webhook || '';
        }
    } else {
        // Check if legacy formatting exists? No, assuming main process handles it or returns null
        // If we want to support 'profile1' -> 'p1' migration, it should happen in main.js
        console.log(`No credentials found for ${pid}`);
    }
}

// === Helpers ===

// In-app replacement for window.confirm(), which blocks the renderer thread
// and draws in OS chrome that ignores the app's theme.
function confirmDialog(message, confirmLabel = 'Confirm') {
    return new Promise(resolve => {
        const backdrop = document.getElementById('confirm-backdrop');
        const btnOk = document.getElementById('confirm-ok');
        const btnCancel = document.getElementById('confirm-cancel');
        if (!backdrop) return resolve(window.confirm(message));

        document.getElementById('confirm-message').textContent = message;
        btnOk.textContent = confirmLabel;
        backdrop.hidden = false;
        btnOk.focus();

        const close = (result) => {
            backdrop.hidden = true;
            btnOk.removeEventListener('click', onOk);
            btnCancel.removeEventListener('click', onCancel);
            backdrop.removeEventListener('mousedown', onBackdrop);
            document.removeEventListener('keydown', onKey);
            resolve(result);
        };
        const onOk = () => close(true);
        const onCancel = () => close(false);
        const onBackdrop = (e) => { if (e.target === backdrop) close(false); };
        const onKey = (e) => {
            if (e.key === 'Escape') close(false);
            else if (e.key === 'Enter') close(true);
        };

        btnOk.addEventListener('click', onOk);
        btnCancel.addEventListener('click', onCancel);
        backdrop.addEventListener('mousedown', onBackdrop);
        document.addEventListener('keydown', onKey);
    });
}

function setLoading(btn, isLoading, text) {
    if (isLoading) {
        btn.dataset.original = btn.innerHTML;
        btn.innerHTML = text;
        btn.disabled = true;
    } else {
        btn.innerHTML = btn.dataset.original || 'Action';
        btn.disabled = false;
    }
}

let _toastQueue = [];
let _toastFlushPending = false;

function _flushToasts() {
    _toastFlushPending = false;
    if (_toastQueue.length === 0) return;

    const batch = _toastQueue.splice(0, _toastQueue.length);
    const container = document.getElementById('toast-container');
    if (!container) return;

    for (const { msg, type } of batch) {
        const t = document.createElement('div');
        t.className = `toast toast-${type} show`;
        t.innerHTML = `<span class="toast-message">${msg}</span>`;
        container.appendChild(t);
        setTimeout(() => t.remove(), 3000);
    }
}

function showToast(msg, type = 'info') {
    _toastQueue.push({ msg, type });
    if (!_toastFlushPending) {
        _toastFlushPending = true;
        requestAnimationFrame(_flushToasts);
    }
}

// Global scope for collapse toggles (onclick in HTML)
window.toggleSection = function (id) {
    const content = document.getElementById(`${id}-content`);
    const chevron = document.getElementById(`${id}-chevron`);
    const isOpen = content.classList.contains('open');

    if (isOpen) {
        content.classList.remove('open');
        chevron.textContent = '▼';
    } else {
        content.classList.add('open');
        chevron.textContent = '▲';
    }
};
