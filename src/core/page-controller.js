import { sleep, randomDelay } from "../utils/random.js";
import { moveMouse, humanClick, pointInBox } from "./human-input.js";
import logger from "../utils/logger.js";
import config from "../utils/config.js";
import NetworkListener from "./network-listener.js";
import memoryWatchdog from "../utils/memory-watchdog.js";
import selectorHealth from "../utils/selector-health.js";

/**
 * Orchestrates page interactions, navigation, and resource management.
 * Provides stealth-oriented clicking, SPA navigation, and performance optimizations.
 */

/** Hosts the game itself serves from. Nothing here is ever blocked. */
const GAME_HOSTS = ["granbluefantasy.jp", "mbga.jp"];

/** Third-party hosts that exist only to track. Matched on hostname. */
const TRACKER_HOSTS = [
  "google-analytics.com",
  "googleanalytics.com",
  "googletagmanager.com",
  "g-acp.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "scorecardresearch.com",
];

/**
 * Decides whether a URL is a third-party tracker.
 *
 * Matching is on the hostname, never the whole URL. The previous version
 * tested `url.includes("ads.")` against the full string, which matches the
 * game's own `preloads.js`, `uploads.json` and `threads.js` -- aborting the
 * game's own scripts, on the game's own domain. Game hosts are therefore
 * excluded up front, and the ad patterns only apply to the host.
 *
 * @param {string} url - Already lowercased request URL.
 * @returns {boolean} True when the request is a third-party tracker.
 */
export function isTrackerUrl(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return false; // data:, blob:, about: -- not trackers, leave them alone
  }

  // The game's own origins are never tracker traffic, whatever the path says.
  if (GAME_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return false;

  if (TRACKER_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;

  // Generic third-party ad/analytics hosts, e.g. ads.example.com.
  return (
    host.startsWith("ads.") ||
    host.startsWith("adservice.") ||
    host.startsWith("analytics.") ||
    host.includes("doubleclick")
  );
}

class PageController {
  /**
   * @param {import('puppeteer').Page} page - The Puppeteer page instance.
   * @param {import('winston').Logger} [scopedLogger] - Optional scoped logger instance.
   */
  constructor(page, scopedLogger = null, profileId = "default") {
    this.page = page;
    this.logger = scopedLogger || logger;
    this.profileId = profileId;
    this.network = new NetworkListener(page, this.logger);
    this.network.owner = this; // back-ref so listener-driven reloads can clear the click cache
    this.network.start();
    this.requestHandler = null;
    this.lastMousePos = { x: 0, y: 0 };

    // --- Frame Recovery ---
    // A detached Frame can never be reattached, so recovery means binding to a
    // brand new page. The handler is supplied by the bot layer (it owns the
    // BrowserManager); without one, a detach stays fatal as before.
    this.recoveryHandler = null;
    this.perfPrefs = { blockResources: false, turbo: false };
    this.recoverAttempts = 0;
    this.recoverInFlight = null;

    // Disable background throttling via CDP immediately to prevent performance drops when tab is inactive
    this.disableBackgroundThrottling().catch(() => { });

    // Let the watchdog see this renderer. Without it, it can only report the
    // Node/Electron process, which is not where a browser bot's memory goes.
    memoryWatchdog.registerRenderer(this.profileId, () => this.getRendererMemory());
  }

  // --- Resource Management ---

  /**
   * Enables interception to block trackers, images, and media.
   * Significantly reduces bandwidth and boosts performance during heavy raiding.
   */
  async enableResourceBlocking() {
    if (this.blockingEnabled) return;
    this.blockingEnabled = true;

    await this.page.setRequestInterception(true);

    const blockedAssetTypes = this._resolveBlockedAssetTypes();

    this.requestHandler = (req) => {
      const url = req.url().toLowerCase();
      const resourceType = req.resourceType();

      const isTracker = isTrackerUrl(url);

      // Blocking the game's own sprites/audio is visible to the game server,
      // not just to the network: a client that fetches the battle JSON but
      // never the assets that go with it has no plausible human explanation.
      // Third-party trackers are always safe to drop; game assets only go for
      // the types the operator explicitly listed.
      const isBlockedGameAsset =
        blockedAssetTypes.includes(resourceType) && !isTracker;

      if (isTracker || isBlockedGameAsset) {
        req.abort();
      } else {
        req.continue();
      }
    };

    this.page.on("request", this.requestHandler);
    this.logger.info(
      blockedAssetTypes.length
        ? `[Core] State: Resource blocking active (trackers + ${blockedAssetTypes.join(", ")})`
        : "[Core] State: Resource blocking active (trackers only — set stealth.blocked_asset_types for images/media/fonts)"
    );
  }

  /**
   * Resolves which of the game's own resource types to drop.
   *
   * `stealth.blocked_asset_types` is the current setting; the older boolean
   * `stealth.block_game_assets` still works as an all-three alias, but only
   * when the list is absent, so an explicit empty list is not overridden.
   *
   * @returns {string[]} Subset of image/media/font, possibly empty.
   * @private
   */
  _resolveBlockedAssetTypes() {
    const VALID = ["image", "media", "font"];
    const configured = config.get("stealth.blocked_asset_types", undefined);

    if (configured === undefined || configured === null) {
      return config.get("stealth.block_game_assets", false) ? [...VALID] : [];
    }

    if (!Array.isArray(configured)) {
      this.logger.warn(
        "[Core] stealth.blocked_asset_types is not a list — blocking trackers only"
      );
      return [];
    }

    const normalized = configured.map((t) => String(t).trim().toLowerCase());
    const unknown = normalized.filter((t) => !VALID.includes(t));
    if (unknown.length) {
      this.logger.warn(
        `[Core] Ignoring unknown stealth.blocked_asset_types entries: ${unknown.join(", ")}`
      );
    }
    return normalized.filter((t) => VALID.includes(t));
  }

  /**
   * Disables interception and restores normal resource loading.
   */
  async disableResourceBlocking() {
    if (!this.requestHandler && !this.blockingEnabled) return;

    if (this.requestHandler) {
      this.page.off("request", this.requestHandler);
      this.requestHandler = null;
    }

    try {
      if (!this.page.isClosed()) {
        await this.page.setRequestInterception(false);
        this.logger.info("[Core] State: Resource blocking inactive");
      }
    } catch (e) {
      // Ignore if context is lost or already disabled
    }

    this.blockingEnabled = false;
  }

  /**
   * Overrides browser throttling via CDP to ensure stable performance in the background.
   */
  async disableBackgroundThrottling() {
    let client = null;
    try {
      client = await this.page.target().createCDPSession();

      // Disable focusless throttling
      await client.send("Emulation.setFocuslessThrottlingEnabled", {
        enabled: false,
      });

      // Force the page to stay in the 'active' lifecycle state
      await client.send("Page.setWebLifecycleState", { state: "active" });

      this.logger.debug("[Core] State: Background throttling disabled");
    } catch (error) {
      this.logger.debug("[Core] State: CDP throttling override failure");
    } finally {
      if (client) {
        await client.detach().catch(() => { });
      }
    }
  }

  /**
   * Returns a cached CDP session, creating one if needed.
   */
  async getCDPClient() {
    if (!this._cdpClient) {
      this._cdpClient = await this.page.target().createCDPSession();
    }
    return this._cdpClient;
  }

  /**
   * Clears the browser's HTTP response cache via CDP.
   * Safe to call at any time — does not affect cookies or session data.
   */
  async clearBrowserCache() {
    try {
      const client = await this.getCDPClient();
      await client.send('Network.clearBrowserCache');
      this.logger.info('[Memory] Browser HTTP cache cleared');
    } catch (e) {
      this._cdpClient = null;
      this.logger.debug(`[Memory] Browser cache clear failed: ${e.message}`);
    }
  }

  /**
   * Forces a garbage collection in the *renderer*, via CDP.
   *
   * The previous version called `global.gc()`, which was wrong twice over. It
   * is gated on `--expose-gc`, which no npm script passes, so it was a no-op in
   * every real run; and even with the flag it collects Node's heap, while the
   * heap that actually grows over a long session is the page's. CDP reaches the
   * renderer without putting `window.gc` in the page, which is a fingerprint
   * (see `auditFingerprint` in fingerprint.js) -- that is why the renderer
   * `--js-flags=--expose-gc` is deliberately absent from the launch args.
   */
  async triggerGC() {
    try {
      const client = await this.getCDPClient();
      await client.send("HeapProfiler.collectGarbage");
      this.logger.debug("[Memory] Renderer GC triggered");
    } catch (e) {
      this._cdpClient = null;
      this.logger.debug(`[Memory] Renderer GC failed: ${e.message}`);
    }
  }

  /**
   * Reads the renderer's memory counters over CDP.
   *
   * `process.memoryUsage()` only ever sees the Node/Electron side. For a
   * browser bot that is the small half: the page's JS heap and its retained
   * DOM are where a long session actually grows, and they live in another
   * process entirely.
   *
   * @returns {Promise<{jsHeapUsed: number, jsHeapTotal: number, documents: number,
   *   nodes: number, listeners: number}|null>} Byte/count metrics, or null if
   *   the renderer is unreachable.
   */
  async getRendererMemory() {
    try {
      const client = await this.getCDPClient();
      await client.send("Performance.enable").catch(() => {});
      const { metrics } = await client.send("Performance.getMetrics");
      const read = (name) => metrics.find((m) => m.name === name)?.value ?? 0;

      return {
        jsHeapUsed: read("JSHeapUsedSize"),
        jsHeapTotal: read("JSHeapTotalSize"),
        documents: read("Documents"),
        nodes: read("Nodes"),
        listeners: read("JSEventListeners"),
      };
    } catch (e) {
      this._cdpClient = null;
      this.logger.debug(`[Memory] Renderer metrics unavailable: ${e.message}`);
      return null;
    }
  }

  /**
   * Injects CSS to suppress animations and transitions for maximum speed.
   * Known as "Turbo Mode" — reduces CPU usage significantly.
   */
  async enableTurboCSS() {
    try {
      if (this.turboEnabled) return;

      // Dedupe without a marker attribute. `data-ganenblue-turbo` was a branded
      // string any page script could find with one querySelector -- a plainer
      // giveaway than the pptr:evaluate sourceURL that stealth-eval.js exists
      // to suppress. The sheet is adopted rather than appended, so there is no
      // <style> element in the DOM to enumerate at all.
      const alreadyInjected = await this.page.evaluate(() => {
        const marks = (rules) =>
          [...rules].some((r) => r.cssText && r.cssText.includes('animation-duration: 1ms'));
        for (const sheet of document.adoptedStyleSheets || []) {
          try { if (marks(sheet.cssRules)) return true; } catch { /* cross-origin */ }
        }
        for (const style of document.querySelectorAll('style')) {
          if (style.textContent && style.textContent.includes('animation-duration: 1ms')) return true;
        }
        return false;
      }).catch(() => false);

      this.turboEnabled = true;
      if (alreadyInjected) {
        this.logger.debug("[Core] Turbo CSS already injected in page — skipping duplicate");
        return;
      }

      await this.page.evaluate(() => {
        // Rules kept: collapsing animation and transition time, which is where
        // the compositor cost actually is.
        //
        // Rules dropped on purpose:
        //   canvas { visibility: hidden }  -- the game renders battle content
        //     to canvas, and a hidden canvas is both visible to getComputedStyle
        //     and a plausible way to break rendering-dependent checks.
        //   pointer-events: none on .prt-character / .prt-navi- / .prt-battle-field
        //     -- real dispatched clicks at real coordinates now pass through
        //     those elements to whatever sits beneath, which is a correctness
        //     bug as much as a tell.
        const css = `
          *, *::before, *::after {
            animation-duration: 1ms !important;
            animation-iteration-count: 1 !important;
            transition-duration: 1ms !important;
            animation-delay: 0ms !important;
            transition-delay: 0ms !important;
          }
          .prt-loading-container, #loading-mask { background: #000 !important; }
          [class*="effect-"], [class*="particle-"] { display: none !important; }
          [class*="btn-ability"]::before, [class*="btn-ability"]::after { display: none !important; }
          [class*="result-animation"], [class*="result-bg"], [class*="result-image"] { display: none !important; }
        `;
        try {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(css);
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        } catch {
          // Constructable stylesheets unavailable: fall back to a plain <style>
          // with no identifying attribute.
          const style = document.createElement('style');
          style.textContent = css;
          document.head.appendChild(style);
        }
      });
      this.logger.info("[Core] State: Turbo CSS active (Animations suppressed)");
    } catch (e) {
      this.logger.warn("[Core] Failed to inject Turbo CSS", e);
    }
  }

  // --- Interaction (Clicking & Mouse) ---

  /**
   * Performs a click using cached coordinates to minimize DOM lookups in time-sensitive loops.
   * @param {string} selector - The CSS selector for the element.
   * @param {number} [stabilityDelay=15] - Ms delay to wait for DOM readiness before clicking.
   */
  async cachedClick(selector, stabilityDelay = 15) {
    if (!this._clickCache) this._clickCache = new Map();

    let box = this._clickCache.get(selector);
    if (!box) {
      try {
        const el = await this.page.$(selector);
        if (el) {
          box = await el.boundingBox();
          await el.dispose();
          if (box) this._clickCache.set(selector, box);
        }
      } catch (e) {
        this.logger.debug(`[Debug] Core: cachedClick element lookup failed (${e.message})`);
      }
    }

    if (!box) {
      throw new Error(`Element not found for cached click: ${selector}`);
    }

    if (stabilityDelay > 0) {
      await sleep(stabilityDelay);
    }

    // Same gaussian draw clickSafe uses. A flat ±2px jitter here would give the
    // cached path a visibly different click distribution from the uncached one,
    // which splits a single "user" into two distinguishable habits.
    const { x, y } = pointInBox(box);

    await humanClick(this.page, this.lastMousePos, x, y, { fast: true });
    this.logger.debug(`[Debug] Cached Click: ${selector} (${stabilityDelay}ms delay)`);
  }

  /**
   * Clears the coordinate cache. Should be called when the page structure changes.
   */
  clearClickCache() {
    if (this._clickCache) this._clickCache.clear();
  }

  /**
   * Clicks an element with randomized offset, Gaussian distribution, and human-like delays.
   * @param {string} selector - CSS selector of the element.
   * @param {object} [options] - Configuration for the click.
   * @param {boolean} [options.waitAfter=true] - Whether to sleep after the click.
   * @param {number} [options.delay] - Sleep duration after the click.
   * @param {number} [options.preDelay] - Sleep duration before the click.
   * @param {number} [options.maxRetries=3] - Retry attempts on failure.
   * @param {number} [options.timeout=5000] - Ms to wait for element visibility.
   * @param {boolean} [options.silent=false] - If true, suppresses warning logs on failure.
   * @param {boolean} [options.fast=false] - If true, skips human-like delays and reduces mouse resolution.
   */
  async clickSafe(selector, options = {}) {
    // Global slow-down lever. Scales only the *default* pauses around a click —
    // call sites that pass an explicit delay are usually racing a network
    // response, so stretching those would break them rather than slow them.
    const scale = config.get("pacing.speed_scale", 1);
    const {
      waitAfter = true,
      delay = Math.round(randomDelay(100, 300) * scale),
      preDelay = Math.round(randomDelay(200, 500) * scale),
      maxRetries = 3,
      timeout = 5000,
      silent = false,
      fast = false,
    } = options;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const found = await this.waitForElement(selector, timeout);
        if (!found) throw new Error(`Element not found: ${selector}`);

        if (!fast && preDelay > 0) {
          await sleep(preDelay);
        }

        const element = await this.page.$(selector);
        if (!element) throw new Error(`Element handle not found: ${selector}`);

        const box = await element.boundingBox();
        await element.dispose();

        if (!box) throw new Error(`Bounding box not found for: ${selector}`);

        // Gaussian draw near centre, clamped inside a 5% margin.
        const { x: randomX, y: randomY } = pointInBox(box);

        // Paced travel plus a held press — see human-input.js for why both
        // matter more than the curve shape.
        await humanClick(this.page, this.lastMousePos, randomX, randomY, { fast });

        this.logger.debug(`[Debug] Stealth Click: ${selector} at (${Math.round(randomX)}, ${Math.round(randomY)})`);

        if (waitAfter) await sleep(delay);
        return true;
      } catch (error) {
        if (!silent) {
          this.logger.warn(`[Core] Click attempt ${attempt}/${maxRetries} failed: ${selector}`);
        }
        if (attempt === maxRetries) throw error;
        await sleep(1000);
      }
    }
  }

  /**
   * Moves the mouse cursor to a target along a paced, human-rate path.
   *
   * Delegates to human-input.js, which owns the event spacing and overshoot
   * behaviour. Kept as a method because bots and tests call it directly.
   *
   * @param {number} targetX - Target X coordinate.
   * @param {number} targetY - Target Y coordinate.
   * @param {boolean} [fast=false] - Hot path: fewer points, tighter spacing.
   */
  async moveMouseHumanLike(targetX, targetY, fast = false) {
    try {
      await moveMouse(this.page, this.lastMousePos, targetX, targetY, { fast });
    } catch (e) {
      this.logger.debug(`[Debug] Human mouse move failed (swallowing): ${e.message}`);
    }
  }

  // --- Utility & Error Handling ---

  /**
   * Determines if a thrown error is related to network instability or context loss.
   * @param {Error} error - The error to analyze.
   * @returns {boolean} True if the error is considered network-related.
   */
  isNetworkError(error) {
    const message = error.message || "";
    return (
      message.includes("Navigation timeout") ||
      message.includes("net::ERR") ||
      message.includes("Protocol error") ||
      message.includes("Session closed") ||
      message.includes("Target closed") ||
      message.includes("Execution context was destroyed") ||
      message.includes("Execution context is not available in detached frame") ||
      message.includes("Cannot read properties of null") ||
      message.includes("detached Frame") ||
      message.includes("Frame was detached")
    );
  }

  /**
   * Checks if the controlled page is still active and connected.
   */
  isAlive() {
    try {
      return this.page && !this.page.isClosed();
    } catch (e) {
      return false;
    }
  }

  /**
   * Registers the callback used to obtain a replacement page after a detach.
   * @param {(() => Promise<import('puppeteer').Page|null>)|null} handler
   */
  setRecoveryHandler(handler) {
    this.recoveryHandler = typeof handler === "function" ? handler : null;
  }

  /**
   * Binds this controller to a new Page. Every page-scoped flag is reset because
   * request interception, injected CSS and CDP overrides all died with the old frame.
   * @param {import('puppeteer').Page} page - Freshly acquired page.
   */
  async rebind(page) {
    this.page = page;
    this.detachedState = false;
    this.blockingEnabled = false;
    this.turboEnabled = false;
    this.requestHandler = null;
    this.lastMousePos = { x: 0, y: 0 };

    // Keeps the emitter instance (and its bot subscriptions) alive
    this.network.rebind(page);

    await this.disableBackgroundThrottling().catch(() => { });

    if (this.perfPrefs.blockResources) {
      await this.enableResourceBlocking().catch((e) =>
        this.logger.warn("[Core] Failed to restore resource blocking", e),
      );
    }
    if (this.perfPrefs.turbo) {
      await this.enableTurboCSS().catch((e) =>
        this.logger.warn("[Core] Failed to restore turbo CSS", e),
      );
    }
  }

  /**
   * Attempts to survive a detached frame by acquiring a fresh page and rebinding.
   * Detached Frame objects are permanently dead — this is the only recovery path.
   * @returns {Promise<boolean>} True if the controller is usable again.
   */
  async recover() {
    if (!this.recoveryHandler) return false;
    if (this.recoverInFlight) return this.recoverInFlight;

    const maxAttempts = config.get("recovery.max_attempts", 5);
    if (this.recoverAttempts >= maxAttempts) {
      this.logger.error(
        `[Recovery] Giving up after ${this.recoverAttempts} rebind attempts`,
      );
      return false;
    }

    this.recoverAttempts++;
    this.recoverInFlight = (async () => {
      this.logger.warn(
        `[Recovery] Frame detached — rebinding to a new page (attempt ${this.recoverAttempts}/${maxAttempts})`,
      );
      try {
        const page = await this.recoveryHandler();
        if (!page) {
          this.logger.error("[Recovery] No replacement page available");
          return false;
        }
        await this.rebind(page);
        this.logger.info("[Recovery] Page rebound — resuming automation");
        return true;
      } catch (e) {
        this.logger.error(`[Recovery] Rebind failed: ${e.message}`);
        return false;
      } finally {
        this.recoverInFlight = null;
      }
    })();

    return this.recoverInFlight;
  }

  /**
   * True when the error indicates the frame/page is permanently gone and only a
   * rebind can restore control.
   * @param {Error} error
   * @returns {boolean}
   */
  isDetachedError(error) {
    const message = error?.message || "";
    return (
      message === "DETACHED_FRAME" ||
      message.includes("detached Frame") ||
      message.includes("Frame was detached") ||
      message.includes("Execution context is not available in detached frame")
    );
  }

  /**
   * Signals a fatal frame detachment, which usually requires a bot restart.
   * @param {Error} error - The source detachment error.
   */
  handleDetachedFrame(error) {
    this.logger.error("[Safety] Browser frame detached. High risk of detection.");
    this.logger.warn("[Safety] Halting bot immediately.");

    this.detachedState = true;
    const safetyError = new Error("DETACHED_FRAME");
    safetyError.original = error;
    throw safetyError;
  }

  // --- Observation & Waiting ---

  /**
   * Waits for a selector to appear in the DOM and becomes visible.
   */
  async waitForElement(selector, timeout = config.get("timeouts.element_wait", 10000)) {
    try {
      await this.page.waitForSelector(selector, { timeout, visible: true });
      selectorHealth.record(selector, true);
      return true;
    } catch (error) {
      selectorHealth.record(selector, false);
      this.logger.debug(`[Debug] Element not found: ${selector} (URL: ${this.page.url()})`);
      return false;
    }
  }

  /**
   * Non-throwing check for element existence.
   */
  async elementExists(selector, timeout = 2000, visible = false) {
    try {
      await this.page.waitForSelector(selector, { timeout, visible });
      selectorHealth.record(selector, true);
      return true;
    } catch {
      selectorHealth.record(selector, false);
      return false;
    }
  }

  /**
   * Retrieves text content from an element. Returns empty string if failed.
   */
  async getText(selector) {
    try {
      return await this.page.$eval(selector, (el) => el.textContent);
    } catch (e) {
      this.logger.debug(`[Debug] Core: getText failed (${e.message})`);
      return "";
    }
  }

  // --- Navigation & Page Flow ---

  /**
   * Navigates to a URL with retry logic and "Hard Reload" fallback.
   * For SPA transitions, use gotoSPA().
   */
  async goto(url, options = {}) {
    const { maxRetries = 3 } = options;

    for (let i = 0; i < maxRetries; i++) {
      try {
        this.logger.info(`[Core] Navigation target: ${url}`);
        return await this.page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: config.get("timeouts.page_load", 30000),
          ...options,
        });
      } catch (error) {
        if (this.isDetachedError(error)) {
          // The Page object is dead; retrying on it can never succeed. Swap in a
          // fresh page, then let the loop retry the navigation on that page.
          if (await this.recover()) continue;

          this.logger.error(`[Critical] Frame detached - cannot retry navigation`);
          throw new Error("DETACHED_FRAME");
        }

        if (this.isNetworkError(error) && i < maxRetries - 1) {
          const waitTime = 2000 * (i + 1);
          this.logger.warn(`[Network] Error during navigation, retrying...`);
          await this.reloadHard().catch(() => { });
          await sleep(waitTime);
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Performs an SPA-safe navigation to a GBF hash URL.
   * Handles edge cases where setting location.hash might be ignored by the game router.
   */
  async gotoSPA(url, options = {}) {
    const { timeout = 15000, waitForSelector = null, clickSelector = null } = options;
    const targetHash = url.match(/#.+/) ? url.match(/#.+/)[0] : "";

    if (clickSelector) {
      this.logger.info(`[Core] Navigation (Click): ${clickSelector}`);
      try {
        // Real pointer, not page.click's teleport-and-press.
        await this.clickSafe(clickSelector, { fast: true, waitAfter: false, maxRetries: 1 });
      } catch (e) {
        this.logger.debug(`[Core] Page click refresh failed. Falling back to hash.`);
      }
    } else {
      if (!targetHash) return this.goto(url, options);

      this.logger.info(`[Core] Navigation (SPA): ${targetHash}`);
      try {
        await this.page.evaluate((target) => {
          const current = window.location.hash;
          if (current === target || current === target.replace("#", "")) {
            history.replaceState(null, "", "#");
          }
          window.location.hash = target.replace(/^#/, "");
        }, targetHash);
      } catch (e) {
        this.logger.debug(`[Core] gotoSPA evaluate failed, falling back to goto: ${e.message}`);
        return this.goto(url);
      }
    }

    const deadline = Date.now() + timeout;
    if (waitForSelector) {
      await this.elementExists(waitForSelector, timeout);
      return;
    }

    const success = await this.waitForSPAUpdate(Math.max(0, deadline - Date.now()));
    if (!success) {
      const reloadBtn = config.selector("navigation.footerReload");
      if (await this.elementExists(reloadBtn, 100)) {
        this.logger.info("[Core] SPA transition seems stuck. Triggering footer reload...");
        await this.clickSafe(reloadBtn, { fast: true, silent: true }).catch(() => { });
        await sleep(500);
      }
    }

    await sleep(10);
    await this.waitForFrameStable(500);
  }

  /**
   * Performs a hard browser reload and clears the HTTP cache to prevent memory bloat on long runs.
   */
  async reloadHard() {
    this.logger.info("[Core] Action: Hard Reload (Full page reset)");
    this.clearClickCache();
    await this.page.reload({ waitUntil: "networkidle2", timeout: 60000 });
    // The HTTP cache is deliberately NOT cleared here. The reload has already
    // dropped the page context, which is what frees the retained memory; wiping
    // the cache on top of that frees almost nothing and forces the whole SPA to
    // be re-downloaded, re-parsed and re-decoded on the next navigation. This
    // path runs on every inactivity watchdog and frame recovery, so the cost
    // recurred constantly. Periodic cache clearing still happens on the
    // run-count schedule in quest-bot/raid-bot (`bot.cache_clear_interval`).
    await this.waitForFrameStable(1000);
  }

  /**
   * Attempts to use the in-game footer refresh button for a "Soft Reload".
   */
  async reloadSoft(options = { fast: true }) {
    this.logger.info("[Core] Action: Soft Refresh (Footer button)");
    this.clearClickCache();
    const reloadBtn = config.selector("navigation.footerReload");

    if (await this.elementExists(reloadBtn, 500, true)) {
      try {
        await this.clickSafe(reloadBtn, { fast: true, waitAfter: false, maxRetries: 1 });
        await sleep(150);
        await this.waitForSPAUpdate(options.fast ? 500 : 5000);
        return;
      } catch (e) {
        this.logger.debug(`[Core] Soft refresh click failed: ${e.message}`);
      }
    }

    this.logger.debug("[Core] Soft refresh unavailable, falling back to page.reload");
    await this.page.reload({ waitUntil: "domcontentloaded" });
    await this.waitForFrameStable(500);
  }

  /**
   * Standardized reload strategy.
   */
  async reloadPage() {
    await this.reloadSoft();
  }

  /**
   * Monitors the game loading overlay and network state to confirm SPA page load.
   */
  async waitForSPAUpdate(timeout = 3000) {
    const start = Date.now();
    try {
      await sleep(150);
      await Promise.race([
        this.page.waitForFunction(
          (loadingSelector) => {
            const loader = document.querySelector(loadingSelector);
            if (!loader) return true;
            const style = window.getComputedStyle(loader);
            return (
              style.display === "none" ||
              style.visibility === "hidden" ||
              style.opacity === "0"
            );
          },
          { timeout },
          config.selector("common.loadingAny")
        ),
        this.page.waitForNetworkIdle({ idleTime: 400, timeout }).catch(() => { })
      ]);
      this.logger.debug(`[Core] SPA update finished (${Date.now() - start}ms)`);
      return true;
    } catch (e) {
      this.logger.debug(`[Core] SPA update wait reached timeout (${Date.now() - start}ms)`);
      return false;
    }
  }

  /**
   * Ensures the Puppeteer frame context is stable and reattached after transitions.
   */
  async waitForFrameStable(timeout = 3000) {
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
      if (await this.isFrameAttached()) {
        await sleep(20);
        return true;
      }
      await sleep(20);
    }
    this.logger.warn("[Warn] Core: Frame stability timeout");
    return false;
  }

  /**
   * Core frame health check.
   */
  async isFrameAttached() {
    try {
      if (this.page.mainFrame().isDetached()) return false;
      return await this.page
        .evaluate(() => document.readyState, { timeout: 200 })
        .then(() => true)
        .catch(() => false);
    } catch (e) {
      return false;
    }
  }

  /**
   * Cleanup controller resources.
   */
  async stop() {
    selectorHealth.report(this.logger);
    memoryWatchdog.unregisterRenderer(this.profileId);
    if (this.network) {
      this.network.stop();
      this.network.clearAllListeners();
    }
    await this.disableResourceBlocking();
    if (this._cdpClient) {
      await this._cdpClient.detach().catch(() => {});
      this._cdpClient = null;
    }
  }
}

export default PageController;

