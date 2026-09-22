import { jest } from '@jest/globals';
import { deriveIdentity, auditFingerprint, formatAudit } from '../src/core/fingerprint.js';
import { SessionPacer, humanDelay, nextRefreshGap } from '../src/utils/humanizer.js';

const CHROME_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Minimal page double: auditFingerprint only needs page.evaluate. */
function fakePage(raw) {
    return { evaluate: async () => raw };
}

/** A fingerprint with nothing wrong with it. */
function cleanRaw(overrides = {}) {
    return {
        userAgent: CHROME_UA,
        webdriver: false,
        platform: 'Win32',
        languages: ['en-US', 'en'],
        hardwareConcurrency: 8,
        deviceMemory: 8,
        pluginCount: 5,
        mimeTypeCount: 2,
        hasChromeObject: true,
        hasChromeRuntime: true,
        hasWindowGc: false,
        isSecureContext: true,
        outerDimensionsZero: false,
        screen: { w: 1920, h: 1080, availW: 1920, availH: 1040, depth: 24 },
        timezone: 'Asia/Tokyo',
        maxTouchPoints: 0,
        driverGlobals: [],
        uaData: { platform: 'Windows', mobile: false, brands: ['Not_A Brand/8', 'Chromium/131', 'Google Chrome/131'] },
        webgl: { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)' },
        notificationPermission: 'default',
        notificationQueryState: 'prompt',
        ...overrides,
    };
}

const ids = (report) => report.leaks.map((l) => l.id);

describe('deriveIdentity', () => {
    it('strips the headless marker from the UA', () => {
        const ua = CHROME_UA.replace('Chrome/131', 'HeadlessChrome/131');
        expect(deriveIdentity(ua).userAgent).not.toMatch(/Headless/);
    });

    it('builds Client Hints brands matching the UA major version', () => {
        const { metadata, chromeMajor } = deriveIdentity(CHROME_UA, { platform: 'win32' });
        expect(chromeMajor).toBe('131');
        expect(metadata.brands).toEqual(
            expect.arrayContaining([
                { brand: 'Chromium', version: '131' },
                { brand: 'Google Chrome', version: '131' },
            ])
        );
        // GREASE entry: real Chrome always ships one.
        expect(metadata.brands.some((b) => b.brand === 'Not_A Brand')).toBe(true);
        expect(metadata.platform).toBe('Windows');
    });

    it('labels an Edge UA as Microsoft Edge', () => {
        const edgeUA = `${CHROME_UA} Edg/131.0.2903.70`;
        const { metadata } = deriveIdentity(edgeUA);
        expect(metadata.brands.some((b) => b.brand === 'Microsoft Edge')).toBe(true);
        expect(metadata.brands.some((b) => b.brand === 'Google Chrome')).toBe(false);
    });

    it('maps the platform to the Client Hints name', () => {
        expect(deriveIdentity(CHROME_UA, { platform: 'darwin' }).metadata.platform).toBe('macOS');
        expect(deriveIdentity(CHROME_UA, { platform: 'linux' }).metadata.platform).toBe('Linux');
    });
});

describe('auditFingerprint', () => {
    it('reports no leaks for a coherent fingerprint', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw()));
        expect(report.leaks).toEqual([]);
    });

    it('flags the webdriver flag and headless UA', async () => {
        const report = await auditFingerprint(
            fakePage(cleanRaw({ webdriver: true, userAgent: CHROME_UA.replace('Chrome/131', 'HeadlessChrome/131') }))
        );
        expect(ids(report)).toEqual(expect.arrayContaining(['navigator.webdriver', 'headless-ua']));
    });

    it('flags automation globals left on window', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ driverGlobals: ['cdc_adoQpoasnfa76pfcZLmcfl_Array'] })));
        const leak = report.leaks.find((l) => l.id === 'driver-globals');
        expect(leak.severity).toBe('high');
    });

    it('flags a software WebGL renderer', async () => {
        const report = await auditFingerprint(
            fakePage(cleanRaw({ webgl: { vendor: 'Google Inc.', renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))' } }))
        );
        expect(ids(report)).toContain('webgl-software');
    });

    it('flags the stealth plugin WebGL constant', async () => {
        // fingerprint.com identified a build as puppeteer_stealth from exactly
        // this pair while auditFingerprint reported "no known leaks".
        const report = await auditFingerprint(
            fakePage(cleanRaw({ webgl: { vendor: 'Intel Inc.', renderer: 'Intel Iris OpenGL Engine' } }))
        );
        expect(ids(report)).toContain('webgl-stealth-constant');
    });

    it('flags a macOS GPU string on a Windows browser', async () => {
        const report = await auditFingerprint(
            fakePage(cleanRaw({ webgl: { vendor: 'Intel Inc.', renderer: 'Intel Iris OpenGL Engine' } }))
        );
        expect(ids(report)).toContain('webgl-platform-mismatch');
    });

    it('accepts a genuine Windows ANGLE renderer', async () => {
        const report = await auditFingerprint(
            fakePage(cleanRaw({
                webgl: {
                    vendor: 'Google Inc. (Intel)',
                    renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x0000A7A0) Direct3D11 vs_5_0 ps_5_0, D3D11)',
                },
            }))
        );
        expect(ids(report)).not.toContain('webgl-platform-mismatch');
        expect(ids(report)).not.toContain('webgl-stealth-constant');
    });

    it('flags a spoofed core count against the real machine', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ hardwareConcurrency: 4 })), { cores: 16 });
        expect(ids(report)).toContain('hardware-concurrency-mismatch');
    });

    it('does not flag a matching core count', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ hardwareConcurrency: 16 })), { cores: 16 });
        expect(ids(report)).not.toContain('hardware-concurrency-mismatch');
    });

    it('skips the core check when the host count is unknown', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ hardwareConcurrency: 4 })));
        expect(ids(report)).not.toContain('hardware-concurrency-mismatch');
    });

    it('flags a UA / Client Hints platform disagreement', async () => {
        const report = await auditFingerprint(
            fakePage(cleanRaw({ uaData: { platform: 'macOS', mobile: false, brands: ['Chromium/131'] } }))
        );
        expect(ids(report)).toContain('ua-ch-mismatch');
    });

    it('flags a Chrome version disagreement between UA and Client Hints', async () => {
        const report = await auditFingerprint(
            fakePage(cleanRaw({ uaData: { platform: 'Windows', mobile: false, brands: ['Chromium/120'] } }))
        );
        expect(ids(report)).toContain('ua-ch-version-mismatch');
    });

    it('flags a navigator.platform that contradicts the UA', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ platform: 'Linux x86_64' })));
        expect(ids(report)).toContain('platform-mismatch');
    });

    it('flags the Notification permission mismatch', async () => {
        const report = await auditFingerprint(
            fakePage(cleanRaw({ notificationPermission: 'denied', notificationQueryState: 'prompt' }))
        );
        expect(ids(report)).toContain('permissions-mismatch');
    });

    it('does not flag missing Client Hints outside a secure context', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ uaData: null, isSecureContext: false })));
        expect(ids(report)).not.toContain('ua-data-missing');
    });

    it('flags missing Client Hints in a secure context', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ uaData: null, isSecureContext: true })));
        expect(ids(report)).toContain('ua-data-missing');
    });

    it('flags window.gc', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ hasWindowGc: true })));
        expect(ids(report)).toContain('window.gc');
    });

    it('formats a readable summary', async () => {
        const report = await auditFingerprint(fakePage(cleanRaw({ webdriver: true })));
        const lines = formatAudit(report);
        expect(lines[0]).toMatch(/1 issue/);
        expect(lines.join('\n')).toMatch(/HIGH/);
    });
});

describe('humanDelay', () => {
    it('is right-skewed: the median sits below the mean', () => {
        const samples = Array.from({ length: 4000 }, () => humanDelay(1000));
        const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
        const median = samples.slice().sort((a, b) => a - b)[Math.floor(samples.length / 2)];
        expect(median).toBeLessThan(mean);
        expect(median).toBeGreaterThan(800);
        expect(median).toBeLessThan(1200);
    });

    it('honours the ceiling', () => {
        for (let i = 0; i < 500; i++) {
            expect(humanDelay(1000, 1.5, 2000)).toBeLessThanOrEqual(2000);
        }
    });
});

describe('SessionPacer', () => {
    const silentLogger = { info: () => { }, warn: () => { }, debug: () => { } };

    it('takes a long break on schedule and a short one in between', async () => {
        jest.useFakeTimers();
        try {
            const pacer = new SessionPacer({
                logger: silentLogger,
                microEvery: [2, 2],
                microBreakMs: [10, 10],
                longEvery: [4, 4],
                longBreakMs: [50, 50],
            });

            const kinds = [];
            for (let i = 0; i < 4; i++) {
                const p = pacer.betweenRuns({ isRunning: () => true });
                await jest.advanceTimersByTimeAsync(5000);
                kinds.push(await p);
            }

            expect(kinds[1]).toBe('micro');
            expect(kinds[3]).toBe('long');
            expect(pacer.breaksTaken).toBe(1);
        } finally {
            jest.useRealTimers();
        }
    });

    it('does not advance the break schedule for an uncounted iteration', async () => {
        // Regression: the bot loops on failed joins and retries too, so counting
        // every iteration made breaks fire several times more often than
        // long_break_every_runs implies (seen live: 160 "runs" for 34 quests).
        const pacer = new SessionPacer({
            logger: silentLogger,
            microEvery: [2, 2],
            longEvery: [3, 3],
        });

        jest.useFakeTimers();
        try {
            for (let i = 0; i < 20; i++) {
                const pending = pacer.betweenRuns({ counted: false });
                await jest.advanceTimersByTimeAsync(5000);
                expect(await pending).toBe('none');
            }
        } finally {
            jest.useRealTimers();
        }

        expect(pacer.runs).toBe(0);
        expect(pacer.breaksTaken).toBe(0);
    });

    it('still counts completed runs when uncounted ones are interleaved', async () => {
        const pacer = new SessionPacer({ logger: silentLogger, microEvery: [99, 99], longEvery: [99, 99] });

        jest.useFakeTimers();
        try {
            for (let i = 0; i < 5; i++) {
                const skipped = pacer.betweenRuns({ counted: false });
                await jest.advanceTimersByTimeAsync(5000);
                await skipped;

                const counted = pacer.betweenRuns({ counted: true });
                await jest.advanceTimersByTimeAsync(5000);
                await counted;
            }
        } finally {
            jest.useRealTimers();
        }

        expect(pacer.runs).toBe(5);
    });

    it('does nothing when disabled', async () => {
        const pacer = new SessionPacer({ logger: silentLogger, enabled: false });
        await expect(pacer.betweenRuns()).resolves.toBe('none');
        expect(pacer.runs).toBe(0);
    });

    it('tightens cadence after a CAPTCHA', () => {
        const pacer = new SessionPacer({ logger: silentLogger, longEvery: [50, 100] });
        const before = pacer.longEvery.slice();
        pacer.noteCaptcha();
        expect(pacer.longEvery[0]).toBeLessThan(before[0]);
        expect(pacer.captchas).toBe(1);
        expect(pacer.resumeCooldownMs).toBeGreaterThan(0);
    });

    it('raises the fatigue multiplier as the session ages', () => {
        const pacer = new SessionPacer({ logger: silentLogger, fatigueMax: 1.5 });
        expect(pacer.fatigue).toBeCloseTo(1, 2);
        pacer.startedAt = Date.now() - 4 * 3600000;
        expect(pacer.fatigue).toBeCloseTo(1.5, 2);
    });

    it('requests a stop once past the soft session cap', async () => {
        const pacer = new SessionPacer({ logger: silentLogger, sessionMinutes: 60, microEvery: [99, 99], longEvery: [99, 99] });
        pacer.startedAt = Date.now() - 61 * 60000;
        await pacer.betweenRuns();
        expect(pacer.shouldStop).toBe(true);
    });
});

describe('nextRefreshGap', () => {
    const sample = (n, opts) => Array.from({ length: n }, () => nextRefreshGap(opts));

    it('stays inside the window when not lingering', () => {
        const gaps = sample(2000, { min: 2500, max: 9000, lingerChance: 0 });
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2500);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(9000);
    });

    it('is a distribution, not a constant — this is the whole point', () => {
        const gaps = sample(500, { min: 2500, max: 9000, lingerChance: 0 });
        // A fixed floor would collapse to one value; require real spread.
        expect(new Set(gaps).size).toBeGreaterThan(400);
        const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        const variance = gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length;
        expect(Math.sqrt(variance)).toBeGreaterThan(500);
    });

    it('favours the low end of the window', () => {
        const gaps = sample(2000, { min: 2500, max: 9000, lingerChance: 0 });
        const median = gaps.slice().sort((a, b) => a - b)[1000];
        const midpoint = (2500 + 9000) / 2;
        expect(median).toBeLessThan(midpoint);
    });

    it('has no modal spike at the window edges', () => {
        // Regression: clamping out-of-range draws to min/max put ~11% of all
        // gaps onto exactly two values, which is the constant this exists to
        // avoid. Resampling keeps every value rare.
        const gaps = sample(20000, { min: 2500, max: 9000, lingerChance: 0 });
        const counts = new Map();
        for (const g of gaps) counts.set(g, (counts.get(g) || 0) + 1);
        const commonest = Math.max(...counts.values());
        expect(commonest / gaps.length).toBeLessThan(0.01);
    });

    it('occasionally lingers past the ceiling', () => {
        const gaps = sample(3000, { min: 2500, max: 9000, lingerChance: 0.5, lingerMultiplier: [2, 4] });
        expect(gaps.some((g) => g > 9000)).toBe(true);
    });

    it('never lingers when the chance is zero', () => {
        expect(sample(1000, { min: 1000, max: 2000, lingerChance: 0 }).every((g) => g <= 2000)).toBe(true);
    });

    it('returns 0 when disabled', () => {
        expect(nextRefreshGap({ min: 0, max: 0 })).toBe(0);
    });

    it('tolerates a reversed window', () => {
        const gaps = sample(200, { min: 9000, max: 2500, lingerChance: 0 });
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2500);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(9000);
    });

    it('handles a degenerate window', () => {
        expect(nextRefreshGap({ min: 3000, max: 3000, lingerChance: 0 })).toBe(3000);
    });
});
