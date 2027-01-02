/**
 * Shared helpers for the bot modules (QuestBot, RaidBot, SkipBot, AutoQuestBot).
 *
 * Extracted to remove logic that had been copy-pasted across all four bots.
 * Composition (plain functions taking the bot's collaborators) is used instead
 * of a base class so the existing construction flow and class shapes are left
 * untouched.
 */

import config from "../utils/config.js";
import notifier from "../utils/notifier.js";
import { SessionPacer } from "../utils/humanizer.js";

/**
 * Builds the session pacer a bot uses between runs. Reads the `pacing:` block
 * of default.yaml so every bot inherits the same cadence policy.
 *
 * @param {object} bot - the bot instance (needs a logger)
 * @returns {SessionPacer}
 */
export function createPacer(bot) {
  return new SessionPacer({
    logger: bot.logger,
    enabled: config.get("pacing.enabled", true),
    microEvery: config.get("pacing.micro_break_every_runs", [4, 9]),
    microBreakMs: config.get("pacing.micro_break_ms", [1500, 7000]),
    longEvery: config.get("pacing.long_break_every_runs", [35, 70]),
    longBreakMs: config.get("pacing.long_break_ms", [90000, 420000]),
    fatigueMax: config.get("pacing.fatigue_max", 1.35),
    sessionMinutes: config.get("pacing.session_soft_cap_minutes", 0),
    captchaCooldownMs: config.get("pacing.captcha_cooldown_ms", 600000),
  });
}

/**
 * The pause a bot takes after finishing one run. Replaces the fixed
 * `sleep(50)` that made every cycle boundary identical.
 *
 * @param {object} bot - the bot instance (needs pacer, isRunning)
 * @param {object} [options]
 * @param {boolean} [options.counted=true] - False when the loop iterated without
 *   completing a run (failed join, retry, recovery). Those get the small gap but
 *   do not advance the break schedule, which is expressed per completed run.
 * @returns {Promise<void>}
 */
export async function pauseBetweenRuns(bot, options = {}) {
  const { counted = true } = options;
  if (!bot.pacer) bot.pacer = createPacer(bot);
  await bot.pacer.betweenRuns({ isRunning: () => bot.isRunning, counted });

  if (bot.pacer.shouldStop && config.get("pacing.stop_at_soft_cap", false)) {
    bot.logger.warn("[Pacing] Soft session cap reached — stopping");
    bot.isRunning = false;
  }
}

/**
 * Applies the constructor-time performance optimizations (resource blocking and
 * turbo CSS) that every bot shares. Both toggles honor an explicit option and
 * fall back to the stealth config — previously SkipBot and AutoQuestBot ignored
 * the `stealth.turbo_css` config fallback, which this unifies.
 *
 * The underlying enable calls are intentionally fire-and-forget (they race the
 * first navigation) to preserve the original behavior.
 *
 * @param {object} params
 * @param {import('../core/page-controller.js').default} params.controller
 * @param {import('winston').Logger} params.logger
 * @param {object} params.options - The bot's constructor options.
 */
export function applyPerformanceOptions({ controller, logger, options = {} }) {
  // Lets the controller rebind to a fresh page when the frame detaches (screen
  // lock, renderer crash). Supplied by the caller that owns the BrowserManager.
  controller.setRecoveryHandler(options.onRecover || null);

  const blockResources =
    options.blockResources !== undefined
      ? options.blockResources
      : config.get("stealth.block_resources", false);

  // Remembered so a post-detach rebind can re-apply both toggles on the new page
  controller.perfPrefs.blockResources = !!blockResources;

  if (blockResources) {
    logger.info("[System] Image blocking enabled");
    controller
      .enableResourceBlocking()
      .catch((e) => logger.warn("[System] Failed to enable image blocking", e));
  }

  const turboMode =
    options.turboMode !== undefined
      ? options.turboMode
      : config.get("stealth.turbo_css", true);

  controller.perfPrefs.turbo = !!turboMode;

  if (turboMode) {
    controller
      .enableTurboCSS()
      .catch((e) => logger.warn("[System] Failed to enable turbo CSS", e));
  }
}

/**
 * Checks the selectors that should exist on every screen, once per session.
 *
 * Most selectors are screen-specific and can only be judged from how often they
 * are looked up and missed at runtime (see src/utils/selector-health.js). The
 * handful under `health.always_present` in selectors.yaml are different: if one
 * of those is gone the game UI has changed, and saying so once up front is
 * cheaper than letting every lookup for it time out for the rest of the run.
 *
 * Fire-and-forget: a stale selector is worth a warning, never a failed start.
 *
 * @param {object} params
 * @param {import('../core/page-controller.js').default} params.controller
 * @param {import('winston').Logger} params.logger
 * @returns {Promise<string[]>} The keys that did not match.
 */
export async function checkAlwaysPresentSelectors({ controller, logger }) {
  const keys = config.selectors?.health?.always_present;
  if (!Array.isArray(keys) || keys.length === 0) return [];

  const missing = [];
  for (const key of keys) {
    let selector;
    try {
      selector = config.selector(key);
    } catch (e) {
      logger.warn(`[Selectors] ${e.message}`);
      missing.push(key);
      continue;
    }
    if (!(await controller.elementExists(selector, 3000))) {
      missing.push(key);
      logger.warn(
        `[Selectors] ${key} (${selector}) is not on the page — the game UI may have changed`,
      );
    }
  }

  if (missing.length > 0) {
    logger.warn("[Selectors] Update config/selectors.yaml if the game UI changed.");
  } else {
    logger.debug(`[Selectors] ${keys.length} always-present selector(s) OK`);
  }
  return missing;
}

/**
 * Handles a detached-frame error mid-cycle: a detached Frame is permanently
 * dead, so the controller is rebound to a brand new page before the caller
 * retries. Non-detach errors are left for the caller to handle.
 *
 * @param {object} bot - Bot instance exposing `controller` and `logger`.
 * @param {Error} error - The error thrown by the cycle.
 * @returns {Promise<boolean>} True if the frame was detached and recovery succeeded.
 */
export async function recoverIfDetached(bot, error) {
  if (!bot.controller.isDetachedError(error)) return false;

  const recovered = await bot.controller.recover();
  if (!recovered) return false;

  bot.logger.warn("[Recovery] Resuming after frame detach");
  return true;
}

/**
 * Formats a completions-per-hour rate string, guarded against a missing/zero
 * startTime (a stats poll before start() must not divide by NaN/0).
 *
 * @param {number|null} startTime - epoch ms when the session started
 * @param {number} count - number of completions so far
 * @returns {string} e.g. "12.3/h"
 */
export function computeRate(startTime, count) {
  if (!startTime) return "0.0/h";
  const uptimeHours = (Date.now() - startTime) / (1000 * 60 * 60);
  if (uptimeHours <= 0) return "0.0/h";
  return `${(count / uptimeHours).toFixed(1)}/h`;
}

/**
 * Mean of the recorded battle durations, rounded to ms. Returns 0 when empty.
 * @param {number[]} battleTimes
 * @returns {number}
 */
export function averageBattleTime(battleTimes = []) {
  if (battleTimes.length === 0) return 0;
  const sum = battleTimes.reduce((a, b) => a + b, 0);
  return Math.round(sum / battleTimes.length);
}

/**
 * Counts red/blue chests and Gold Bricks from a `battle:result` rewards payload
 * and accumulates them onto the bot instance. Shared by RaidBot and DailyBot —
 * both read the same `option.result_data.rewards` shape (multi-raid results and
 * daily skip_raid results alike).
 *
 * Duplicate payloads are ignored: the same rewards object can reach the bot both
 * from the session listener and from a direct call, which would double-count.
 *
 * @param {object} bot - Bot instance carrying `redChests`, `blueChests`,
 *   `goldBricks`, `_lastProcessedRewardsHash` and `logger`.
 * @param {object} rewards - The `rewards` object from the result endpoint.
 * @returns {{red: number, blue: number, bricks: number}|null} Counts added, or
 *   null when nothing was processed (missing or duplicate payload).
 */
export function parseRewardChests(bot, rewards) {
  if (!rewards?.reward_list) {
    if (rewards) bot.logger.warn("[Loot] Rewards present but reward_list missing — no chests counted");
    return null;
  }

  const rl = rewards.reward_list;
  const rewardsHash = `${Object.keys(rl).sort().join(",")}|${JSON.stringify(rl).length}`;
  if (rewardsHash === bot._lastProcessedRewardsHash) {
    bot.logger.debug("[Loot] Rewards already processed (skipping duplicate)");
    return null;
  }

  const added = { red: 0, blue: 0, bricks: 0 };

  if (rl["4"] && !Array.isArray(rl["4"]) && typeof rl["4"] === "object") {
    added.red = Object.keys(rl["4"]).length;
    bot.redChests += added.red;
    if (added.red > 0) bot.logger.info(`[Loot] Red Chests: +${added.red} (Total: ${bot.redChests})`);
  }
  if (rl["11"] && !Array.isArray(rl["11"]) && typeof rl["11"] === "object") {
    added.blue = Object.keys(rl["11"]).length;
    bot.blueChests += added.blue;
    if (added.blue > 0) bot.logger.info(`[Loot] Blue Chests: +${added.blue} (Total: ${bot.blueChests})`);
  }
  for (const bucket of Object.values(rl)) {
    if (bucket && !Array.isArray(bucket) && typeof bucket === "object") {
      for (const item of Object.values(bucket)) {
        if (item?.name === "Gold Brick") {
          const qty = parseInt(item.count) || 1;
          added.bricks += qty;
          bot.goldBricks += qty;
          bot.logger.info(`[Loot] Gold Brick: +${qty} (Total: ${bot.goldBricks})`);
        }
      }
    }
  }

  bot._lastProcessedRewardsHash = rewardsHash;
  return added;
}

/**
 * Checks for the battle "Access Verification" CAPTCHA popup. On detection it
 * notifies and pauses the bot. Identical logic previously lived in both
 * QuestBot and RaidBot.
 *
 * @param {object} bot - the bot instance (needs controller, logger, profileId, pause())
 * @returns {Promise<boolean>} true if a CAPTCHA was detected and the bot paused
 */
export async function checkBattleCaptcha(bot) {
  const selectors = config.selectorGroup("battle");
  if (await bot.controller.elementExists(selectors.captchaPopup, 1000, true)) {
    const headerText = await bot.controller.getText(selectors.captchaHeader);
    if (headerText.includes("Access Verification")) {
      bot.logger.error("[Safety] CAPTCHA detected. Human intervention required");
      // The server has already scored this session as suspicious. Resuming at
      // the old tempo is the quickest way back to the next challenge.
      bot.pacer?.noteCaptcha();
      notifier
        .notifyCaptcha(bot.profileId || "p1")
        .catch((e) => bot.logger.debug("[Notifier] Failed to notify captcha", e));
      bot.pause("CAPTCHA");
      return true;
    }
  }
  return false;
}
