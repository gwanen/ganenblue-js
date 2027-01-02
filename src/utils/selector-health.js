/**
 * Selector drift detector.
 *
 * Game UI updates break CSS selectors, and the failure is quiet: a selector
 * that no longer matches just makes every lookup time out, so the bot degrades
 * into retry loops instead of reporting anything. Recording the outcome of
 * every selector lookup turns that into one line at the end of a session: a
 * selector that was looked up repeatedly and never once matched is a selector
 * the game has renamed.
 *
 * Hits and misses are keyed by the selector string, and the reverse map back
 * to the selectors.yaml key is filled in by Config as keys are resolved, so a
 * report names `battle.attackButton` rather than `.btn-attack-start`.
 */
class SelectorHealth {
  constructor() {
    /** @type {Map<string, {hits: number, misses: number}>} */
    this.stats = new Map();
    /** @type {Map<string, string>} selector string -> selectors.yaml key */
    this.names = new Map();
    this.enabled = true;
  }

  /**
   * Associates a selector string with its config key, for readable reports.
   * @param {string} key - Dot-notation key, e.g. "battle.attackButton".
   * @param {string} selector - The CSS selector it resolves to.
   */
  register(key, selector) {
    if (typeof selector === "string" && !this.names.has(selector)) {
      this.names.set(selector, key);
    }
  }

  /**
   * Records the outcome of one selector lookup.
   * @param {string} selector - The CSS selector that was queried.
   * @param {boolean} found - Whether an element matched.
   */
  record(selector, found) {
    if (!this.enabled || typeof selector !== "string" || !selector) return;
    let entry = this.stats.get(selector);
    if (!entry) {
      entry = { hits: 0, misses: 0 };
      this.stats.set(selector, entry);
    }
    if (found) entry.hits++;
    else entry.misses++;
  }

  /**
   * Selectors that have never matched despite being looked up repeatedly.
   *
   * A miss threshold rather than a single miss, because most selectors are
   * screen-specific: a popup selector legitimately misses on every screen that
   * has no popup. Only a selector with many misses and zero hits across a whole
   * session is evidence of drift rather than of the screen being elsewhere.
   *
   * @param {number} [minMisses=10] - Misses required before a selector is
   *   reported.
   * @returns {Array<{selector: string, key: string, misses: number}>} Suspects,
   *   worst first.
   */
  suspects(minMisses = 10) {
    const out = [];
    for (const [selector, { hits, misses }] of this.stats) {
      if (hits === 0 && misses >= minMisses) {
        out.push({ selector, key: this.names.get(selector) || "(inline)", misses });
      }
    }
    return out.sort((a, b) => b.misses - a.misses);
  }

  /**
   * Every recorded selector, worst hit-rate first. Used by the report command.
   * @returns {Array<{selector: string, key: string, hits: number, misses: number}>}
   */
  all() {
    const out = [];
    for (const [selector, { hits, misses }] of this.stats) {
      out.push({ selector, key: this.names.get(selector) || "(inline)", hits, misses });
    }
    return out.sort((a, b) => {
      const ra = a.hits / (a.hits + a.misses);
      const rb = b.hits / (b.hits + b.misses);
      return ra - rb;
    });
  }

  /**
   * Logs the drift suspects, if any. Silent when nothing looks broken.
   * @param {object} logger - Winston logger or scoped logger.
   * @param {number} [minMisses=10] - Miss threshold, see suspects().
   * @returns {number} How many suspects were reported.
   */
  report(logger, minMisses = 10) {
    const suspects = this.suspects(minMisses);
    if (suspects.length === 0) return 0;

    logger.warn(
      `[Selectors] ${suspects.length} selector(s) never matched this session — the game UI may have changed:`
    );
    for (const s of suspects) {
      logger.warn(`[Selectors]   ${s.key} = ${s.selector} (${s.misses} misses, 0 hits)`);
    }
    logger.warn("[Selectors] Update config/selectors.yaml if the game UI changed.");
    return suspects.length;
  }

  reset() {
    this.stats.clear();
  }
}

export default new SelectorHealth();
export { SelectorHealth };
