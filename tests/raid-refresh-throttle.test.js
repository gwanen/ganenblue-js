import config from '../src/utils/config.js';
import RaidBot from '../src/bot/raid-bot.js';

/**
 * throttleRefresh only needs a logger and its own bookkeeping fields, so it is
 * exercised against the prototype rather than a full RaidBot (which would want
 * a live puppeteer page).
 */
function fakeBot() {
    return {
        logger: { debug: () => { }, info: () => { }, warn: () => { } },
        throttleRefresh: RaidBot.prototype.throttleRefresh,
    };
}

describe('RaidBot.throttleRefresh', () => {
    const original = {};

    beforeEach(() => {
        original.range = config.get('raid.refresh_interval_ms', null);
        original.legacy = config.get('raid.min_refresh_interval_ms', 0);
    });

    afterEach(() => {
        config.set('raid.refresh_interval_ms', original.range);
        config.set('raid.min_refresh_interval_ms', original.legacy);
    });

    it('does not wait on the first refresh', async () => {
        config.set('raid.refresh_interval_ms', [400, 600]);
        const bot = fakeBot();

        const started = Date.now();
        const waited = await bot.throttleRefresh();

        expect(waited).toBe(0);
        expect(Date.now() - started).toBeLessThan(150);
        expect(bot._lastRefreshAt).toBeGreaterThan(0);
    });

    it('waits out the sampled gap on the next refresh', async () => {
        config.set('raid.refresh_interval_ms', [300, 400]);
        const bot = fakeBot();

        await bot.throttleRefresh();
        const gap = bot._nextRefreshGap;
        expect(gap).toBeGreaterThanOrEqual(300);

        const started = Date.now();
        await bot.throttleRefresh();
        const elapsed = Date.now() - started;

        // sleep() adds +/-15% jitter, so allow a band rather than an exact value.
        expect(elapsed).toBeGreaterThan(gap * 0.7);
        expect(elapsed).toBeLessThan(gap * 1.5);
    });

    it('samples a fresh gap after each refresh instead of reusing one', async () => {
        config.set('raid.refresh_interval_ms', [2000, 9000]);
        const bot = fakeBot();

        const gaps = [];
        for (let i = 0; i < 20; i++) {
            bot._lastRefreshAt = null; // skip the actual waiting
            await bot.throttleRefresh();
            gaps.push(bot._nextRefreshGap);
        }

        expect(new Set(gaps).size).toBeGreaterThan(10);
    });

    it('credits time already spent in the cycle', async () => {
        config.set('raid.refresh_interval_ms', [300, 300]);
        const bot = fakeBot();

        await bot.throttleRefresh();
        // Pretend the previous raid cycle already burned the whole gap.
        bot._lastRefreshAt = Date.now() - 5000;

        const started = Date.now();
        await bot.throttleRefresh();
        expect(Date.now() - started).toBeLessThan(150);
    });

    it('is a no-op when disabled', async () => {
        config.set('raid.refresh_interval_ms', [0, 0]);
        config.set('raid.min_refresh_interval_ms', 0);
        const bot = fakeBot();

        await bot.throttleRefresh();
        bot._lastRefreshAt = Date.now() - 1;

        const started = Date.now();
        await expect(bot.throttleRefresh()).resolves.toBe(0);
        expect(Date.now() - started).toBeLessThan(100);
    });

    it('falls back to the legacy floor when no range is configured', async () => {
        config.set('raid.refresh_interval_ms', null);
        config.set('raid.min_refresh_interval_ms', 350);
        const bot = fakeBot();

        await bot.throttleRefresh();
        expect(bot._nextRefreshGap).toBe(350);
    });
});
