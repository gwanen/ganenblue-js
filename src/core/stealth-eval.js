/**
 * Closes the two leaks that puppeteer's evaluate path hands to any page that
 * bothers to look. Both were confirmed against bot-detector.rebrowser.net with
 * this project's own launch config, not assumed from an article.
 *
 * 1. sourceUrlLeak — puppeteer appends `//# sourceURL=pptr:evaluate;<path>` to
 *    every evaluated function. Any Error thrown inside that call carries the
 *    marker *and the absolute path of the local script* in its stack, which a
 *    page reads with `new Error().stack`. It identifies the automation and the
 *    machine in one string.
 *
 *    Fix: puppeteer only adds its comment when the function source does not
 *    already contain one (SOURCE_URL_REGEX in puppeteer-core/common/util.js),
 *    so wrapping the function in one that carries its own comment suppresses it.
 *
 * 2. mainWorldExecution — evaluates run in the page's own JS world, so a page
 *    that has hooked e.g. document.getElementsByClassName sees the automation
 *    call it. Puppeteer already maintains an isolated realm for its internals;
 *    routing evaluates through it shares the DOM but not the JS globals.
 *
 * rebrowser-patches fixes both upstream, but its patches do not apply to
 * puppeteer-core 24.37 (they target <= 24.8), and downgrading would ship an
 * even staler Chromium. This does the same job from outside the library.
 */

/**
 * Wraps a function so its own source carries a sourceURL comment, which stops
 * puppeteer from stamping `pptr:evaluate;<local path>` onto it.
 *
 * The wrapper takes the original arguments as a rest parameter and applies
 * them, so call sites and argument serialisation are unchanged.
 *
 * @param {Function|string} fn - The function passed to evaluate.
 * @param {string} [sourceUrl=''] - Name the page will see instead. Empty gives
 *   the `<anonymous>` frame that ordinary inline script produces.
 * @returns {Function|string} The wrapped function, or the input unchanged if it
 *   is a string expression (puppeteer handles those on a different path).
 */
export function cloakFunction(fn, sourceUrl = '') {
    if (typeof fn !== 'function') return fn;

    const source = fn.toString();
    // Already carries one (ours or the caller's) — leave it alone.
    if (/^[\x20\t]*\/\/[@#] sourceURL=/m.test(source)) return fn;

    try {
        // The comment must sit on its own line for puppeteer's multiline regex.
        return new Function(
            '...__args',
            `//# sourceURL=${sourceUrl}\nreturn (${source}).apply(globalThis, __args);`
        );
    } catch {
        // Anything exotic (bound functions, native code) goes through untouched
        // rather than breaking the call.
        return fn;
    }
}

/**
 * Patches a page's evaluate family in place.
 *
 * Every wrapper falls back to the original method if anything goes wrong, so a
 * failure here degrades stealth rather than breaking the bot.
 *
 * @param {import('puppeteer').Page} page
 * @param {object} [options]
 * @param {string} [options.sourceUrl=''] - Replacement sourceURL.
 * @param {boolean} [options.isolated=false] - Route page.evaluate through the
 *   isolated realm. Safe only while no evaluated code reads main-world globals;
 *   DOM and window.location are shared either way.
 * @param {object} [options.logger]
 * @returns {import('puppeteer').Page} The same page, for chaining.
 */
export function installStealthEval(page, options = {}) {
    if (!page || page.__stealthEvalInstalled) return page;

    const { sourceUrl = '', isolated = false, logger } = options;

    const originalEvaluate = page.evaluate.bind(page);
    const originalEvaluateHandle = page.evaluateHandle.bind(page);
    const originalWaitForFunction = page.waitForFunction.bind(page);
    const originalOnNewDocument = page.evaluateOnNewDocument.bind(page);

    page.evaluate = async (fn, ...args) => {
        const cloaked = cloakFunction(fn, sourceUrl);

        if (isolated && typeof fn === 'function') {
            try {
                // Not cached: the realm is tied to the current frame, and the
                // bot navigates constantly.
                const realm = page.mainFrame().isolatedRealm();
                return await realm.evaluate(cloaked, ...args);
            } catch (error) {
                // A detached frame or a dead context means the caller's own
                // recovery should see the real error, so only fall back for
                // problems with the isolated path itself.
                if (!/isolated|context|realm/i.test(error?.message || '')) throw error;
                logger?.debug?.(`[Stealth] Isolated evaluate unavailable, using main world: ${error.message}`);
            }
        }

        return originalEvaluate(cloaked, ...args);
    };

    // Handles must stay in the world the caller will use them in, so these keep
    // the main world and only lose the sourceURL marker.
    page.evaluateHandle = async (fn, ...args) => originalEvaluateHandle(cloakFunction(fn, sourceUrl), ...args);
    page.waitForFunction = (fn, opts, ...args) => originalWaitForFunction(cloakFunction(fn, sourceUrl), opts, ...args);
    page.evaluateOnNewDocument = (fn, ...args) => originalOnNewDocument(cloakFunction(fn, sourceUrl), ...args);

    page.__stealthEvalInstalled = true;
    return page;
}

export default { cloakFunction, installStealthEval };
