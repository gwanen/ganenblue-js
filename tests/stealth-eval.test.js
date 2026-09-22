import { cloakFunction, installStealthEval } from '../src/core/stealth-eval.js';

// Puppeteer's own test: if the stringified function already carries a sourceURL
// comment it leaves it alone, otherwise it appends `pptr:evaluate;<path>`.
// Copied from puppeteer-core/lib/esm/puppeteer/common/util.js.
const SOURCE_URL_REGEX = /^[\x20\t]*\/\/[@#] sourceURL=\s{0,10}(\S*?)\s{0,10}$/m;

describe('cloakFunction', () => {
    it('produces a function puppeteer will not stamp its own sourceURL onto', () => {
        const cloaked = cloakFunction(() => document.title);
        expect(SOURCE_URL_REGEX.test(cloaked.toString())).toBe(true);
    });

    it('preserves behaviour and arguments', () => {
        const cloaked = cloakFunction((a, b) => a + b);
        expect(cloaked(2, 40)).toBe(42);
    });

    it('preserves async results', async () => {
        const cloaked = cloakFunction(async (x) => x * 2);
        await expect(cloaked(21)).resolves.toBe(42);
    });

    it('propagates thrown errors', () => {
        const cloaked = cloakFunction(() => { throw new Error('boom'); });
        expect(() => cloaked()).toThrow('boom');
    });

    it('uses the configured source url', () => {
        expect(cloakFunction(() => 1, 'app.js').toString()).toContain('//# sourceURL=app.js');
    });

    it('leaves a function that already declares a sourceURL untouched', () => {
        const original = () => {
            //# sourceURL=mine.js
            return 1;
        };
        expect(cloakFunction(original)).toBe(original);
    });

    it('passes non-functions through unchanged', () => {
        expect(cloakFunction('document.title')).toBe('document.title');
    });
});

describe('installStealthEval', () => {
    /** Page double recording what the underlying puppeteer methods received. */
    function fakePage({ isolatedResult = 'isolated', mainResult = 'main' } = {}) {
        const calls = { evaluate: [], isolated: [], handle: [], waitFor: [], onNewDoc: [] };
        const isolatedRealm = {
            evaluate: (fn, ...args) => { calls.isolated.push({ fn, args }); return Promise.resolve(isolatedResult); },
        };
        return {
            calls,
            isolatedRealm,
            mainFrame: () => ({ isolatedRealm: () => isolatedRealm }),
            evaluate: (fn, ...args) => { calls.evaluate.push({ fn, args }); return Promise.resolve(mainResult); },
            evaluateHandle: (fn, ...args) => { calls.handle.push({ fn, args }); return Promise.resolve('handle'); },
            waitForFunction: (fn, opts, ...args) => { calls.waitFor.push({ fn, opts, args }); return Promise.resolve(true); },
            evaluateOnNewDocument: (fn, ...args) => { calls.onNewDoc.push({ fn, args }); return Promise.resolve(); },
        };
    }

    it('cloaks the function handed to every evaluate entry point', async () => {
        const page = fakePage();
        installStealthEval(page);

        await page.evaluate(() => 1);
        await page.evaluateHandle(() => 2);
        await page.waitForFunction(() => 3, { timeout: 100 });
        await page.evaluateOnNewDocument(() => 4);

        const sources = [
            page.calls.evaluate[0].fn,
            page.calls.handle[0].fn,
            page.calls.waitFor[0].fn,
            page.calls.onNewDoc[0].fn,
        ].map((fn) => fn.toString());

        for (const src of sources) {
            expect(SOURCE_URL_REGEX.test(src)).toBe(true);
        }
    });

    it('keeps arguments and options intact', async () => {
        const page = fakePage();
        installStealthEval(page);

        await page.evaluate(() => 1, 'a', 2);
        await page.waitForFunction(() => 1, { timeout: 500 }, 'x');

        expect(page.calls.evaluate[0].args).toEqual(['a', 2]);
        expect(page.calls.waitFor[0].opts).toEqual({ timeout: 500 });
        expect(page.calls.waitFor[0].args).toEqual(['x']);
    });

    it('routes evaluate through the isolated realm when enabled', async () => {
        const page = fakePage();
        installStealthEval(page, { isolated: true });

        await expect(page.evaluate(() => 1)).resolves.toBe('isolated');
        expect(page.calls.isolated).toHaveLength(1);
        expect(page.calls.evaluate).toHaveLength(0);
    });

    it('stays in the main world when isolation is off', async () => {
        const page = fakePage();
        installStealthEval(page, { isolated: false });

        await expect(page.evaluate(() => 1)).resolves.toBe('main');
        expect(page.calls.isolated).toHaveLength(0);
    });

    it('falls back to the main world if the isolated realm is unavailable', async () => {
        const page = fakePage();
        page.isolatedRealm.evaluate = () => Promise.reject(new Error('no isolated world here'));
        installStealthEval(page, { isolated: true, logger: { debug: () => { } } });

        await expect(page.evaluate(() => 1)).resolves.toBe('main');
        expect(page.calls.evaluate).toHaveLength(1);
    });

    it('lets a real page error surface instead of silently retrying', async () => {
        const page = fakePage();
        page.isolatedRealm.evaluate = () => Promise.reject(new Error('boom in page code'));
        installStealthEval(page, { isolated: true });

        await expect(page.evaluate(() => 1)).rejects.toThrow('boom in page code');
        expect(page.calls.evaluate).toHaveLength(0);
    });

    it('is idempotent', async () => {
        const page = fakePage();
        const first = installStealthEval(page);
        const wrapped = page.evaluate;
        installStealthEval(first);
        expect(page.evaluate).toBe(wrapped);
    });

});
