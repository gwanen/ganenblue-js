import PageController from "../core/page-controller.js";
import { sleep } from "../utils/random.js";
import { createScopedLogger } from "../utils/logger.js";
import config from "../utils/config.js";
import notifier from "../utils/notifier.js";
import {
  applyPerformanceOptions,
  computeRate,
  checkBattleCaptcha,
  parseRewardChests,
  recoverIfDetached,
} from "./bot-common.js";

const START_BUTTON = ".btn-usual-ok.se-quest-start";
const FALLBACK_BUTTON = ".btn-usual-ok";
// Error-only popups (failed quest start, quest unavailable, CAPTCHA). Kept
// narrow so the ordinary quest-start confirmation is never mistaken for a
// failure. A failed skip renders e.g. "Error Code: B-001-04930 / Network Error"
// here, and the page only recovers once its OK button is clicked.
const ERROR_POPUP = ".common-pop-error.pop-show, .pop-usual.pop-error.pop-show";
const ERROR_POPUP_OK = ".common-pop-error.pop-show .btn-usual-ok, .pop-usual.pop-error.pop-show .btn-usual-ok";
const ERROR_POPUP_BODY = ".common-pop-error.pop-show .txt-popup-body, .pop-usual.pop-error.pop-show .txt-popup-body";
// The skip response normally lands well inside a second; hold off on popup
// polling so a leftover popup from the previous cycle cannot win the race.
const POPUP_POLL_DELAY = 1000;

// Pro Quest List popup, reachable from #quest/extra via `.btn-pro-list`. It
// carries one banner per skippable quest, and the game marks the ones already
// spent today, so reading it once up front is cheaper (and quieter) than
// learning the same thing from a rejected skip per quest.
const PRO_LIST_URL = "https://game.granbluefantasy.jp/#quest/extra";
const PRO_LIST_BUTTON = ".btn-pro-list";
const PRO_LIST_POPUP = ".pop-pro-quest-list.pop-show";
const PRO_LIST_CLOSE = ".pop-pro-quest-list.pop-show .btn-usual-close";
// All three tabs (normal/high/extra) are rendered at once; only one
// `.prt-stage-quest` is `active`, so every banner is readable without clicking
// through the tabs.
const PRO_LIST_BANNER = ".prt-quest-banner[data-quest-id]";

/**
 * Filters the configured daily quest list down to the ones that should run.
 *
 * @param {Array<object>} all - Quest entries from `daily.quests`.
 * @param {string[]|null} [selected] - Optional quest ids chosen by the caller.
 *   When provided (and non-empty) it wins over each entry's `enabled` flag.
 * @returns {Array<object>} Runnable quests, in config order.
 */
export function resolveDailyQuests(all, selected = null) {
  const quests = (Array.isArray(all) ? all : []).filter((q) => q && q.url);
  if (Array.isArray(selected) && selected.length > 0) {
    const wanted = new Set(selected);
    return quests.filter((q) => wanted.has(q.id));
  }
  return quests.filter((q) => q.enabled !== false);
}

/**
 * Classifies the Pro Quest List banners scraped from the popup.
 *
 * A spent quest renders `.onm-banner-mask` ("You have reached the daily
 * limit.") and its start button carries `disable has-error`. A quest that is
 * not unlocked yet (Regalia Pro, name "???") is `disable` with no mask and no
 * `has-error`, which is a different thing and must not be reported as spent.
 *
 * A live banner also carries the budget on its start button
 * (`data-limited_count` = skips LEFT today, `data-max-limited-count` = the cap
 * in force, campaign value included), so this path yields the same numbers as
 * the XHR and is not merely an exhausted/not-exhausted flag. A spent or locked
 * banner renders a bare `.btn-set-quest` with no counters, hence `remaining`
 * being undefined there rather than 0.
 *
 * @param {Array<{questId: string, name: string, maskText: string, disabled: boolean, hasError: boolean, remaining?: number|null, max?: number|null}>} rows
 * @returns {Map<string, {name: string, exhausted: boolean, locked: boolean, remaining?: number, max?: number}>} Keyed by quest id.
 */
export function classifyProQuestRows(rows) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.questId) continue;
    const mask = (row.maskText || "").replace(/\s+/g, " ").trim();
    // Number(null) is 0, which would read as "spent"; absent means absent.
    const remaining = row.remaining === null || row.remaining === undefined || row.remaining === ""
      ? NaN
      : Number(row.remaining);
    const max = row.max === null || row.max === undefined || row.max === ""
      ? NaN
      : Number(row.max);
    const hasBudget = Number.isFinite(remaining);
    const exhausted =
      /daily limit/i.test(mask) ||
      (!!row.hasError && mask.length > 0) ||
      (hasBudget && remaining <= 0);
    const entry = {
      name: row.name || String(row.questId),
      exhausted,
      locked: !exhausted && !!row.disabled && !row.hasError,
    };
    if (hasBudget) entry.remaining = remaining;
    if (Number.isFinite(max)) entry.max = max;
    out.set(String(row.questId), entry);
  }
  return out;
}

/**
 * Classifies the /rest/quest/skip_quest_list payload (via `quest:skip_list`).
 *
 * `remaining` is the authoritative attempt budget: it already accounts for a
 * running skip campaign, which raises the cap (`max_limited_count`) above the
 * ordinary once-a-day default.
 *
 * @param {Array<{questId: string, name: string, remaining: number, max: number, canSkip: boolean, isOpen: boolean}>} quests
 * @returns {Map<string, {name: string, exhausted: boolean, locked: boolean, remaining: number, max: number}>}
 */
export function classifySkipQuestList(quests) {
  const out = new Map();
  for (const q of Array.isArray(quests) ? quests : []) {
    if (!q || !q.questId) continue;
    const remaining = Number.isFinite(q.remaining) ? q.remaining : 0;
    out.set(String(q.questId), {
      name: q.name || String(q.questId),
      remaining,
      max: Number.isFinite(q.max) ? q.max : 0,
      exhausted: remaining <= 0 && q.isOpen !== false,
      locked: q.isOpen === false || q.canSkip === false,
    });
  }
  return out;
}

/**
 * Drops quests the Pro Quest List reports as spent or locked.
 *
 * Quests missing from the list are kept: an unknown state is not a reason to
 * skip work, and the HTTP 500 path still catches them.
 *
 * @param {Array<object>} quests - Entries from `daily.quests`.
 * @param {Map<string, {exhausted: boolean, locked: boolean}>} states - From classifyProQuestRows.
 * @returns {{runnable: Array<object>, skipped: Array<{quest: object, reason: string}>}}
 */
export function applyProQuestStates(quests, states) {
  const runnable = [];
  const skipped = [];
  for (const quest of Array.isArray(quests) ? quests : []) {
    const id = questIdFromUrl(quest && quest.url);
    const state = id && states ? states.get(id) : null;
    if (state && (state.exhausted || state.remaining === 0)) {
      skipped.push({ quest, reason: "daily limit reached" });
    } else if (state && state.locked) {
      skipped.push({ quest, reason: "not unlocked" });
    } else {
      runnable.push(quest);
    }
  }
  return { runnable, skipped };
}

/**
 * Pulls the game's quest id out of a supporter URL.
 * `#quest/supporter/305441/28/0/18` -> "305441".
 *
 * @param {string} url - A `daily.quests` entry URL.
 * @returns {string|null} The quest id, or null when the URL has none.
 */
export function questIdFromUrl(url) {
  const m = /supporter\/(\d+)/.exec(String(url || ""));
  return m ? m[1] : null;
}

/**
 * Per-quest skip cap, most trustworthy source first.
 *
 * The cap is not a constant: a skip campaign raises the game's
 * `max_limited_count` (commonly 1 -> 3), so the live `limited_count` read from
 * /rest/quest/skip_quest_list wins when the preflight check got one. Config's
 * `max_attempts` is the off-campaign default, used when the check is disabled
 * or failed, and the global cap is the last resort.
 *
 * @param {object} quest - A `daily.quests` entry.
 * @param {number} fallback - `daily.max_attempts_per_quest`.
 * @param {number|null} [live] - Skips left today, per the game.
 * @returns {number} Attempts allowed for this quest.
 */
export function questAttemptCap(quest, fallback, live = null) {
  const fromGame = Number(live);
  if (Number.isFinite(fromGame) && fromGame > 0) return Math.floor(fromGame);
  const n = Number(quest && quest.max_attempts);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Farms the daily "quest skip" targets (Omega Pro, Angel Halo Pro, ...).
 *
 * These quests never enter battle: opening the supporter screen and clicking the
 * OK button POSTs to `/rest/quest/questskip/skip`. A 200 response carries a
 * `raid_id` and the rewards arrive on `/result/content/skip_raid/<raid_id>`;
 * a 500 means the quest has no skips left today, so the bot moves to the next.
 */
class DailyBot {
  /**
   * @param {import('puppeteer').Page} page - The current browser page.
   * @param {object} [options={}] - Bot configuration parameters.
   */
  constructor(page, options = {}) {
    this.profileId = options.profileId || config.get("profile_id") || "p1";
    this.logger = createScopedLogger(this.profileId);
    this.controller = new PageController(page, this.logger, this.profileId);
    this.onBattleEnd = options.onBattleEnd || null;

    this.quests = resolveDailyQuests(
      config.get("daily.quests", []),
      options.quests || null,
    );
    this.repeatUntilFail =
      options.repeatUntilFail !== undefined
        ? options.repeatUntilFail
        : config.get("daily.repeat_until_fail", true);
    this.maxAttemptsPerQuest =
      options.maxAttemptsPerQuest || config.get("daily.max_attempts_per_quest", 20);
    this.loopList =
      options.loopList !== undefined
        ? options.loopList
        : config.get("daily.loop_list", false);
    this.checkLimits =
      options.checkLimits !== undefined
        ? options.checkLimits
        : config.get("daily.check_limits", true);
    this.skipTimeout = config.get("daily.skip_timeout", 10000);
    this.rewardTimeout = config.get("daily.reward_timeout", 5000);

    // Session state
    this.skipsCompleted = 0;
    this.failedQuests = 0;
    this.isRunning = false;
    this.isPaused = false;
    this.pauseReason = null;
    this.startTime = null;
    this.currentQuest = null;
    this.lastSkipTime = 0;
    this.results = new Map(); // quest id -> { name, completed, failed, reason }
    // game quest id -> skips left today, from /rest/quest/skip_quest_list.
    // Empty until the preflight check runs (and stays empty when it is off).
    this.skipsLeft = new Map();

    // Loot counters (shared parser mutates these)
    this.redChests = 0;
    this.blueChests = 0;
    this.goldBricks = 0;
    this._lastProcessedRewardsHash = null;

    applyPerformanceOptions({
      controller: this.controller,
      logger: this.logger,
      options,
    });

    this.onSkipResult = (info) => {
      this.logger.debug(
        `[Daily] Skip signal: ok=${info.ok} status=${info.status} raid=${info.raidId ?? "-"}`,
      );
    };
    this.onResultRewards = ({ rewards }) => parseRewardChests(this, rewards);
  }

  /**
   * Runs every enabled daily quest until it is exhausted (or the cap is hit).
   */
  async start() {
    this.isRunning = true;
    this.skipsCompleted = 0;
    this.failedQuests = 0;
    this.startTime = Date.now();
    this.results = new Map();

    if (this.controller.network) {
      this.controller.network.on("quest:skip_result", this.onSkipResult);
      this.controller.network.on("battle:result", this.onResultRewards);
    }

    if (this.quests.length === 0) {
      this.logger.warn("[Daily] No quests enabled — nothing to run");
      this.stop();
      return;
    }

    this.logger.info(
      `[Bot] Daily session started (${this.quests.length} quests, repeat_until_fail: ${this.repeatUntilFail})`,
    );

    if (this.checkLimits) {
      await this.applyDailyLimits().catch((e) =>
        this.logger.warn(`[Daily] Limit check failed, running the full list: ${e.message}`),
      );
      if (this.quests.length === 0) {
        this.logger.info("[Daily] Every quest is already spent for today");
        this.logSummary();
        this.stop();
        return;
      }
    }

    try {
      do {
        for (const quest of this.quests) {
          if (!this.isRunning) break;

          try {
            await this.runQuest(quest);
          } catch (cycleError) {
            // A detached frame kills the page, not the session: rebind and retry
            // this quest once on the fresh page before giving up.
            if (!(await recoverIfDetached(this, cycleError))) throw cycleError;
            await this.runQuest(quest);
          }
        }

        if (this.loopList && this.isRunning) {
          this.logger.info("[Daily] List complete — looping from the top");
        }
      } while (this.loopList && this.isRunning);
    } catch (error) {
      if (
        this.controller.isNetworkError(error) ||
        error.message.includes("Target closed") ||
        error.message.includes("Session closed")
      ) {
        this.logger.info("[System] Session terminated (browser closed)");
      } else {
        this.logger.error("[Bot] Daily bot error:", error);
        notifier
          .notifyError(this.profileId || "p1", error.message)
          .catch((e) =>
            this.logger.debug("[Notifier] Failed to send error notification", e),
          );
        throw error;
      }
    } finally {
      this.logSummary();
      this.stop();
    }
  }

  /**
   * Reads the Pro Quest List once and drops the quests already spent today.
   *
   * Each quest the game has capped would otherwise cost a navigation, a click
   * and a rejected-skip popup to discover, so one popup read replaces up to
   * twelve of those. A failure here is not fatal: the full list runs and the
   * HTTP 500 path reports the same thing, only later.
   */
  async applyDailyLimits() {
    const states = await this.fetchProQuestStates();
    if (!states || states.size === 0) {
      this.logger.warn(
        "[Daily] Pro Quest List gave no usable state — per-quest caps fall back to config",
      );
      return;
    }

    for (const [questId, state] of states) {
      if (Number.isFinite(state.remaining)) this.skipsLeft.set(questId, state.remaining);
    }

    const { runnable, skipped } = applyProQuestStates(this.quests, states);
    for (const { quest, reason } of skipped) {
      const name = quest.name || quest.id;
      this.results.set(quest.id, { name, completed: 0, failed: 0, reason });
      this.logger.info(`[Daily] ${name} — skipping: ${reason}`);
    }

    this.quests = runnable;
    const caps = runnable
      .map((q) => {
        const left = this.skipsLeft.get(questIdFromUrl(q.url));
        return left === undefined ? null : `${q.name || q.id} x${left}`;
      })
      .filter(Boolean)
      .join(", ");
    this.logger.info(
      `[Daily] Limit check: ${runnable.length} to run, ${skipped.length} skipped${caps ? ` (${caps})` : ""}`,
    );
  }

  /**
   * Opens the Pro Quest List popup and reads each quest's state.
   *
   * Opening it fires /rest/quest/skip_quest_list, which carries the live cap
   * and how many skips are left per quest — the only campaign-aware source, so
   * it wins. The popup's own markup is the fallback: it says which quests are
   * spent ("You have reached the daily limit.") but not how many remain.
   *
   * @returns {Promise<Map<string, {name: string, exhausted: boolean, locked: boolean, remaining?: number, max?: number}>|null>}
   */
  async fetchProQuestStates() {
    await this.dismissErrorPopup(300);
    await this.controller.gotoSPA(PRO_LIST_URL);
    this.controller.clearClickCache();

    // Not `visible: true`: the button is an empty div sized by a background
    // image, so a visibility probe can fail on an element that is there and
    // clickable. Attached is the condition that matters.
    if (!(await this.controller.elementExists(PRO_LIST_BUTTON, 8000))) {
      this.logger.warn(
        "[Daily] Pro list button not found — running without the live skip budget",
      );
      return null;
    }

    // Arm the waiter before the click: the list XHR fires as the popup opens.
    const listSignal = this.waitForEvent("quest:skip_list", this.skipTimeout);

    await this.controller.clickSafe(PRO_LIST_BUTTON, {
      timeout: 2000,
      maxRetries: 1,
      silent: true,
    });

    const popupOpen = await this.controller.elementExists(PRO_LIST_POPUP, 5000, true);
    const listed = await listSignal;

    let states = null;
    if (listed && Array.isArray(listed.quests) && listed.quests.length > 0) {
      states = classifySkipQuestList(listed.quests);
    } else if (popupOpen) {
      const rows = await this.controller.page.evaluate((sel) => {
        const num = (el, attr) => {
          const raw = el && el.getAttribute(attr);
          if (raw === null || raw === undefined || raw === "") return null;
          const n = Number(raw);
          return Number.isFinite(n) ? n : null;
        };
        return Array.from(document.querySelectorAll(sel)).map((el) => {
          const btn = el.querySelector(".btn-set-quest");
          const mask = el.querySelector(".onm-banner-mask");
          return {
            questId: el.getAttribute("data-quest-id") || "",
            name: el.getAttribute("data-chapter-name") || "",
            maskText: mask ? mask.textContent || "" : "",
            disabled: !!btn && btn.classList.contains("disable"),
            hasError: !!btn && btn.classList.contains("has-error"),
            // Present only on a runnable banner; the game puts the live budget
            // here, campaign cap included.
            remaining: num(btn, "data-limited_count"),
            max: num(btn, "data-max-limited-count"),
          };
        });
      }, PRO_LIST_BANNER);
      states = classifyProQuestRows(rows);
      this.logger.info("[Daily] Skip list XHR missed — using the popup markup");
    }

    if (popupOpen) {
      await this.controller
        .clickSafe(PRO_LIST_CLOSE, { timeout: 2000, maxRetries: 1, silent: true })
        .catch(() => { });
      this.controller.clearClickCache();
    }

    return states;
  }

  /**
   * Skips a single quest repeatedly until it fails or the cap is reached.
   * @param {object} quest - Entry from `daily.quests`.
   */
  async runQuest(quest) {
    this.currentQuest = quest.name || quest.id;
    const record = this.results.get(quest.id) || {
      name: quest.name || quest.id,
      completed: 0,
      failed: 0,
      reason: null,
    };
    this.results.set(quest.id, record);

    this.logger.info(`[Daily] ${record.name} — starting`);

    let attempts = 0;
    let retriedTimeout = false;
    // The game caps skips per quest per day (`max_limited_count` on
    // /rest/quest/skip_quest_list). Most Pro quests are 1/day, raised to 3
    // while a skip campaign is running; the Extra entries stay at 1. Use the
    // per-quest value when the config carries one so an exhausted quest costs
    // no extra click, and fall back to the global safety cap otherwise.
    const attemptCap = questAttemptCap(
      quest,
      this.maxAttemptsPerQuest,
      this.skipsLeft.get(questIdFromUrl(quest.url)),
    );

    while (this.isRunning && attempts < attemptCap) {
      if (this.isPaused) {
        await sleep(1000);
        continue;
      }

      attempts++;

      let outcome;
      try {
        outcome = await this.runSingleSkip(quest, attempts);
      } catch (cycleError) {
        if (this.controller.isNetworkError(cycleError)) {
          this.logger.warn(
            `[Daily] Transient error on ${record.name}. Moving on: ${cycleError.message}`,
          );
          record.reason = "network error";
          record.failed++;
          break;
        }
        throw cycleError;
      }

      if (outcome.status === "ok") {
        this.skipsCompleted++;
        record.completed++;
        this.lastSkipTime = Date.now();
        this.logger.info(
          `[Daily] ${record.name} — skip #${record.completed} OK (raid ${outcome.raidId})`,
        );
        if (this.onBattleEnd) this.onBattleEnd(this.getStats());

        if (!this.repeatUntilFail) break;
        await sleep(100);
        continue;
      }

      record.failed++;

      if (outcome.status === "failed") {
        record.reason = `HTTP ${outcome.httpStatus}`;
        this.logger.info(
          `[Daily] ${record.name} — exhausted (HTTP ${outcome.httpStatus})`,
        );
      } else if (outcome.status === "blocked") {
        record.reason = outcome.message || "popup";
        this.logger.warn(`[Daily] ${record.name} — blocked: ${record.reason}`);
      } else if (outcome.status === "captcha") {
        record.reason = "captcha";
        this.logger.warn(`[Daily] ${record.name} — paused on CAPTCHA`);
      } else if (outcome.status === "unavailable") {
        record.reason = "start button not found";
        this.logger.warn(`[Daily] ${record.name} — start button not found`);
      } else if (outcome.status === "timeout" && !retriedTimeout) {
        // One retry: a slow supporter screen can swallow the first attempt.
        retriedTimeout = true;
        record.failed--;
        attempts--;
        this.logger.warn(`[Daily] ${record.name} — no skip response, retrying once`);
        await sleep(500);
        continue;
      } else {
        record.reason = "no skip response";
        this.logger.warn(`[Daily] ${record.name} — no skip response`);
      }

      break;
    }

    if (record.completed === 0) this.failedQuests++;
    this.logger.info(
      `[Daily] ${record.name}: ${record.completed} done, ${record.failed} failed${record.reason ? ` (${record.reason})` : ""}`,
    );
    this.currentQuest = null;
  }

  /**
   * Navigates to the quest supporter screen and clicks OK to consume one skip.
   * @param {object} quest - Entry from `daily.quests`.
   * @param {number} attempt - 1-based attempt counter (for logging).
   * @returns {Promise<{status: string, raidId?: number, httpStatus?: number, message?: string}>}
   */
  async runSingleSkip(quest, attempt) {
    const name = quest.name || quest.id;
    this.logger.debug(`[Daily] ${name} — attempt ${attempt}: navigating`);

    // A popup left over from a previous failure blocks the start button, so
    // clear it before navigating.
    await this.dismissErrorPopup(300);

    await this.controller.gotoSPA(quest.url);
    this.controller.clearClickCache();

    let selector = START_BUTTON;
    if (!(await this.controller.elementExists(START_BUTTON, 8000, true))) {
      if (await this.controller.elementExists(FALLBACK_BUTTON, 1000, true)) {
        selector = FALLBACK_BUTTON;
        this.logger.debug(`[Daily] ${name} — using generic OK button`);
      } else {
        const dismissed = await this.dismissErrorPopup(500);
        if (dismissed === "captcha") return { status: "captcha" };
        return { status: "unavailable", message: dismissed };
      }
    }

    // Each skip is a separate raid, and two skips of the same quest routinely
    // return byte-identical reward payloads. Clear the dedup hash per attempt so
    // the second skip's loot is not mistaken for a repeat of the first.
    this._lastProcessedRewardsHash = null;

    // Arm the network waiters before clicking so a fast response is not missed.
    const skipSignal = this.waitForEvent("quest:skip_result", this.skipTimeout);
    const popupSignal = this.waitForErrorPopup(this.skipTimeout);

    await this.controller
      .clickSafe(selector, { timeout: 2000, maxRetries: 1, fast: true, silent: true })
      .catch((e) =>
        this.logger.debug(`[Daily] ${name} — start click failed: ${e.message}`),
      );

    const outcome = await Promise.race([
      skipSignal.then((r) => (r ? { type: "skip", result: r } : null)),
      popupSignal.then((m) => (m ? { type: "popup", message: m } : null)),
    ]);

    if (outcome?.type === "skip") {
      const { ok, raidId, status } = outcome.result;
      if (!ok) {
        // A rejected skip raises the "Network Error" popup; the page stays stuck
        // behind it until OK is clicked, so clear it before the next quest.
        const dismissed = await this.dismissErrorPopup();
        if (dismissed === "captcha") return { status: "captcha" };
        return { status: "failed", httpStatus: status, message: dismissed };
      }

      // Rewards land on /result/content/skip_raid/<raid_id>; the session
      // listener counts them, we only wait so the page settles before the
      // next navigation.
      await this.waitForEvent("battle:result", this.rewardTimeout);
      return { status: "ok", raidId };
    }

    if (outcome?.type === "popup") {
      const dismissed = await this.dismissErrorPopup();
      if (dismissed === "captcha") return { status: "captcha" };
      return { status: "blocked", message: dismissed || outcome.message };
    }

    const dismissed = await this.dismissErrorPopup(500);
    if (dismissed === "captcha") return { status: "captcha" };
    return { status: "timeout" };
  }

  /**
   * Clears the game's error popup ("Error Code: B-001-…", quest unavailable) by
   * clicking its OK button, which refreshes the page. Nothing else works until
   * the popup is gone.
   *
   * The CAPTCHA popup shares the same class, so it is checked first and left
   * alone — dismissing it would hide a state that needs a human.
   *
   * @param {number} [timeout=3000] - Ms to wait for the popup to appear.
   * @returns {Promise<string|null>} The popup text, "captcha", or null if none.
   */
  async dismissErrorPopup(timeout = 3000) {
    if (!(await this.controller.elementExists(ERROR_POPUP, timeout, true))) {
      return null;
    }

    if (await this.checkCaptcha()) return "captcha";

    const body = await this.controller.getText(ERROR_POPUP_BODY).catch(() => "");
    const text = (body || "error popup").replace(/\s+/g, " ").trim().slice(0, 120);
    this.logger.warn(`[Daily] Error popup: ${text} — dismissing`);

    this.controller.clearClickCache();
    await this.controller
      .clickSafe(ERROR_POPUP_OK, { timeout: 2000, maxRetries: 2, silent: true })
      .catch((e) => this.logger.debug(`[Daily] Popup OK click failed: ${e.message}`));

    // The OK click reloads the page; give it a moment and confirm the popup went.
    await sleep(500);
    if (await this.controller.elementExists(ERROR_POPUP, 1500, true)) {
      this.logger.warn("[Daily] Error popup still present — reloading");
      await this.controller.reloadHard().catch(() => { });
      await sleep(500);
    }

    return text;
  }

  /**
   * Resolves with the first payload of a network event, or null on timeout.
   * @param {string} eventName - NetworkListener event name.
   * @param {number} timeout - Ms to wait.
   * @returns {Promise<object|null>}
   */
  waitForEvent(eventName, timeout) {
    const network = this.controller.network;
    if (!network) return Promise.resolve(null);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        network.off(eventName, onEvent);
        resolve(value);
      };
      const onEvent = (data) => finish(data || {});
      const timer = setTimeout(() => finish(null), timeout);
      network.on(eventName, onEvent);
    });
  }

  /**
   * Polls for an error popup (not enough AP, quest unavailable, CAPTCHA).
   * @param {number} timeout - Ms to poll before giving up.
   * @returns {Promise<string|null>} The popup text, or null if none appeared.
   */
  async waitForErrorPopup(timeout) {
    const deadline = Date.now() + timeout;
    await sleep(POPUP_POLL_DELAY);
    while (Date.now() < deadline && this.isRunning) {
      const text = await this.controller.page
        .evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el || el.offsetHeight === 0) return null;
          return (el.innerText || "").trim().slice(0, 120);
        }, ERROR_POPUP)
        .catch(() => null);

      if (text) return text || "error popup";
      await sleep(250);
    }
    return null;
  }

  async checkCaptcha() {
    return checkBattleCaptcha(this);
  }

  /**
   * Prints the per-quest result table for the session.
   */
  logSummary() {
    if (this.results.size === 0) return;

    this.logger.info("[Daily] ===== Session Summary =====");
    for (const record of this.results.values()) {
      this.logger.info(
        `[Daily] ${record.name.padEnd(24)} | done ${record.completed} | failed ${record.failed}${record.reason ? ` | ${record.reason}` : ""}`,
      );
    }
    this.logger.info(
      `[Daily] Totals: ${this.skipsCompleted} skips | Red ${this.redChests} | Blue ${this.blueChests} | Gold Bricks ${this.goldBricks}`,
    );
  }

  pause(reason) {
    this.isPaused = true;
    this.pauseReason = reason || "Paused";
    this.logger.info("[Daily] Bot paused");
  }

  resume() {
    this.isPaused = false;
    this.pauseReason = null;
    this.logger.info("[Daily] Bot resumed");
  }

  stop() {
    this.isRunning = false;
    if (this.controller && this.controller.network) {
      this.controller.network.removeListener("quest:skip_result", this.onSkipResult);
      this.controller.network.removeListener("battle:result", this.onResultRewards);
    }
    this.controller.stop().catch(() => { });
    this.logger.info("[System] Shutdown initiated");
  }

  /**
   * Compiles session statistics for reporting.
   * @returns {object} Summary of skips, loot, and per-quest breakdown.
   */
  getStats() {
    return {
      completedQuests: this.skipsCompleted,
      isRunning: this.isRunning,
      isPaused: this.isPaused,
      pauseReason: this.pauseReason || null,
      startTime: this.startTime,
      avgBattleTime: 0,
      avgTurns: 0,
      battleCount: this.skipsCompleted,
      lastBattleTime: 0,
      rate: computeRate(this.startTime, this.skipsCompleted),
      redChests: this.redChests,
      blueChests: this.blueChests,
      goldBricks: this.goldBricks,
      currentQuest: this.currentQuest,
      perQuest: Array.from(this.results.entries()).map(([id, r]) => ({ id, ...r })),
    };
  }
}

export default DailyBot;
