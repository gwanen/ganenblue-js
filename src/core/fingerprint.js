/**
 * Fingerprint coherence and leak auditing.
 *
 * Anti-bot scoring rarely hinges on one flag. It hinges on *disagreement*
 * between the many places a browser states the same fact — the UA string, the
 * Client Hints headers, navigator.userAgentData, navigator.platform, the WebGL
 * renderer, the timezone, the Accept-Language header. A randomly generated UA
 * pasted over a real Chrome build contradicts all of them at once and scores
 * far worse than no spoofing at all.
 *
 * So this module does two things:
 *   1. builds an identity that agrees with itself (deriveIdentity/applyIdentity)
 *   2. reports what still leaks, so the tuning is evidence-based (auditFingerprint)
 */

/** Client Hints platform names, keyed by Node's process.platform. */
const CH_PLATFORM = {
    win32: 'Windows',
    darwin: 'macOS',
    linux: 'Linux',
};

/**
 * Client Hints platformVersion for Windows is the *UniversalApiContract*
 * version, not the marketing version: Win 11 reports "15.0.0", Win 10 reports
 * "10.0.0". Getting this wrong while the UA string says "Windows NT 10.0" is a
 * textbook coherence failure.
 */
function windowsPlatformVersion() {
    const release = (process.getSystemVersion?.() || '') + '';
    const build = Number(release.split('.')[2] || 0);
    if (build >= 22000) return '15.0.0';
    return '10.0.0';
}

/**
 * Builds a self-consistent identity from the UA string the launched browser
 * actually reports. Only the headless marker is rewritten; every other token
 * is left as the real binary produced it.
 *
 * @param {string} realUserAgent - Result of browser.userAgent().
 * @param {object} [opts]
 * @param {string} [opts.platform=process.platform] - Node platform key.
 * @returns {{userAgent: string, metadata: object, chromeMajor: string|null}}
 */
export function deriveIdentity(realUserAgent, opts = {}) {
    const platformKey = opts.platform || process.platform;
    // "HeadlessChrome/131.0.0.0" is the single loudest tell in the whole stack.
    const userAgent = String(realUserAgent || '').replace(/HeadlessChrome/g, 'Chrome');

    const chromeMajor = (userAgent.match(/Chrome\/(\d+)/) || [])[1] || null;
    const edgeMajor = (userAgent.match(/Edg\/(\d+)/) || [])[1] || null;

    const brands = [];
    if (chromeMajor) {
        // The "Not_A Brand" entry is GREASE: real Chrome always ships one, and
        // its absence is checkable.
        brands.push({ brand: 'Not_A Brand', version: '8' });
        brands.push({ brand: 'Chromium', version: chromeMajor });
        brands.push({
            brand: edgeMajor ? 'Microsoft Edge' : 'Google Chrome',
            version: edgeMajor || chromeMajor,
        });
    }

    const metadata = {
        brands,
        fullVersionList: brands,
        platform: CH_PLATFORM[platformKey] || 'Windows',
        platformVersion: platformKey === 'win32' ? windowsPlatformVersion() : '',
        architecture: process.arch === 'arm64' ? 'arm' : 'x86',
        bitness: '64',
        model: '',
        mobile: false,
        wow64: false,
    };

    return { userAgent, metadata, chromeMajor };
}

/**
 * Applies an identity so that the UA string, the Client Hints headers and
 * navigator.userAgentData all tell the same story. page.setUserAgent() with
 * metadata routes through Network.setUserAgentOverride, which covers all three;
 * setting only the string (the common mistake) leaves the hints contradicting it.
 *
 * @param {import('puppeteer').Page} page
 * @param {{userAgent: string, metadata: object}} identity
 * @returns {Promise<void>}
 */
export async function applyIdentity(page, identity) {
    if (!identity?.userAgent) return;
    if (identity.metadata?.brands?.length) {
        await page.setUserAgent(identity.userAgent, identity.metadata);
    } else {
        // Firefox and anything else without Client Hints.
        await page.setUserAgent(identity.userAgent);
    }
}

/**
 * Aligns timezone and language. A residential proxy in another region paired
 * with the host machine's timezone is a free, high-confidence flag.
 *
 * @param {import('puppeteer').Page} page
 * @param {object} [opts]
 * @param {string} [opts.timezone] - IANA id, e.g. "Asia/Tokyo".
 * @param {string} [opts.locale] - e.g. "ja-JP".
 * @returns {Promise<void>}
 */
export async function applyLocale(page, opts = {}) {
    const { timezone, locale } = opts;
    if (timezone) {
        await page.emulateTimezone(timezone).catch(() => { });
    }
    if (locale) {
        const languages = locale.includes('-') ? [locale, locale.split('-')[0]] : [locale];
        await page.setExtraHTTPHeaders({
            'Accept-Language': `${languages[0]},${languages[languages.length - 1]};q=0.9`,
        }).catch(() => { });
        // navigator.language(s) must match the header we just set.
        await page.evaluateOnNewDocument((langs) => {
            Object.defineProperty(navigator, 'languages', { get: () => langs });
            Object.defineProperty(navigator, 'language', { get: () => langs[0] });
        }, languages).catch(() => { });
    }
}

/**
 * Collects the values anti-bot scripts actually read, then grades them.
 * Runs entirely in the page so it sees exactly what a detector would.
 *
 * @param {import('puppeteer').Page} page
 * @param {object} [expected] - Host-side truth to compare the page against.
 * @param {number} [expected.cores] - os.cpus().length on this machine.
 * @returns {Promise<{raw: object, leaks: Array<{id:string, severity:'high'|'medium'|'low', detail:string}>}>}
 */
export async function auditFingerprint(page, expected = {}) {
    const raw = await page.evaluate(async () => {
        const out = {};

        out.userAgent = navigator.userAgent;
        out.webdriver = navigator.webdriver === true;
        out.platform = navigator.platform;
        out.languages = Array.from(navigator.languages || []);
        out.hardwareConcurrency = navigator.hardwareConcurrency;
        out.deviceMemory = navigator.deviceMemory;
        out.pluginCount = navigator.plugins ? navigator.plugins.length : 0;
        out.mimeTypeCount = navigator.mimeTypes ? navigator.mimeTypes.length : 0;
        out.hasChromeObject = !!window.chrome;
        out.hasChromeRuntime = !!(window.chrome && window.chrome.runtime);
        out.hasWindowGc = typeof window.gc === 'function';
        // userAgentData only exists in secure contexts, so its absence on
        // about:blank or plain http is normal rather than a leak.
        out.isSecureContext = window.isSecureContext === true;
        out.outerDimensionsZero = window.outerWidth === 0 || window.outerHeight === 0;
        out.screen = { w: screen.width, h: screen.height, availW: screen.availWidth, availH: screen.availHeight, depth: screen.colorDepth };
        out.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        out.maxTouchPoints = navigator.maxTouchPoints;

        // Automation-driver residue left in the global scope by CDP clients and
        // ChromeDriver. Presence is conclusive, not probabilistic.
        out.driverGlobals = Object.getOwnPropertyNames(window).filter((k) =>
            /^(\$?cdc_|_Selenium|callSelenium|_phantom|__nightmare|domAutomation|__driver_|__webdriver_|__fxdriver_|__playwright|__puppeteer)/.test(k)
        );

        // Client Hints vs UA string.
        if (navigator.userAgentData) {
            out.uaData = {
                platform: navigator.userAgentData.platform,
                mobile: navigator.userAgentData.mobile,
                brands: (navigator.userAgentData.brands || []).map((b) => `${b.brand}/${b.version}`),
            };
        } else {
            out.uaData = null;
        }

        // WebGL: headless without a GPU falls back to SwiftShader, which every
        // detector recognises and which hashes identically across all headless hosts.
        try {
            const canvas = document.createElement('canvas');
            const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
            if (gl) {
                const dbg = gl.getExtension('WEBGL_debug_renderer_info');
                out.webgl = {
                    vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
                    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
                };
            } else {
                out.webgl = { vendor: null, renderer: null };
            }
        } catch (e) {
            out.webgl = { error: String(e) };
        }

        // Classic stealth-plugin gap: a headless build reports Notification
        // permission "denied" while the Permissions API still says "prompt".
        try {
            const status = await navigator.permissions.query({ name: 'notifications' });
            out.notificationPermission = typeof Notification !== 'undefined' ? Notification.permission : null;
            out.notificationQueryState = status.state;
        } catch (e) {
            out.notificationPermission = null;
            out.notificationQueryState = null;
        }

        return out;
    });

    const leaks = [];
    const add = (id, severity, detail) => leaks.push({ id, severity, detail });

    if (raw.webdriver) add('navigator.webdriver', 'high', 'reports true — automation flag is visible');
    if (/Headless/i.test(raw.userAgent)) add('headless-ua', 'high', `UA contains a headless marker: ${raw.userAgent}`);
    if (raw.driverGlobals.length) add('driver-globals', 'high', `automation residue on window: ${raw.driverGlobals.join(', ')}`);
    if (raw.hasWindowGc) add('window.gc', 'medium', 'exposed by --js-flags=--expose-gc; no real browser has it');
    if (!raw.hasChromeObject) add('window.chrome', 'high', 'missing on a Chromium UA');
    if (raw.pluginCount === 0) add('navigator.plugins', 'medium', 'empty plugin array');
    if (raw.mimeTypeCount === 0) add('navigator.mimeTypes', 'low', 'empty mimeTypes array');
    if (!raw.languages.length) add('navigator.languages', 'medium', 'empty');
    if (raw.outerDimensionsZero) add('window.outer*', 'high', 'outerWidth/outerHeight are 0 — classic headless signature');
    if (raw.notificationPermission === 'denied' && raw.notificationQueryState === 'prompt') {
        add('permissions-mismatch', 'high', 'Notification.permission=denied but permissions.query=prompt');
    }

    const renderer = String(raw.webgl?.renderer || '');
    const glVendor = String(raw.webgl?.vendor || '');
    if (/swiftshader|llvmpipe|software/i.test(renderer)) {
        add('webgl-software', 'high', `software renderer "${renderer}" — identical hash across all headless hosts`);
    }
    if (!renderer) add('webgl-missing', 'medium', 'WebGL renderer unavailable');

    // puppeteer-extra-plugin-stealth's webgl.vendor evasion hardcodes an Apple
    // GPU. Vendors match the constant directly, and it contradicts a Windows
    // platform besides. This audit previously reported "no leaks" on a build
    // that fingerprint.com identified as puppeteer_stealth from this exact pair.
    if (/^Intel Iris OpenGL Engine$/i.test(renderer.trim()) && /^Intel Inc\.$/i.test(glVendor.trim())) {
        add('webgl-stealth-constant', 'high',
            'WebGL reports the puppeteer-extra-stealth default pair ("Intel Inc." / "Intel Iris OpenGL Engine") — a known automation signature; disable the webgl.vendor evasion');
    }

    // UA string vs Client Hints vs navigator.platform must agree.
    const uaSaysWindows = /Windows NT/.test(raw.userAgent);
    const uaSaysMac = /Macintosh/.test(raw.userAgent);
    const uaSaysLinux = /X11; Linux|Ubuntu/.test(raw.userAgent);
    if (raw.uaData?.platform) {
        const chMatches =
            (uaSaysWindows && raw.uaData.platform === 'Windows') ||
            (uaSaysMac && raw.uaData.platform === 'macOS') ||
            (uaSaysLinux && raw.uaData.platform === 'Linux');
        if (!chMatches) {
            add('ua-ch-mismatch', 'high', `UA says ${uaSaysWindows ? 'Windows' : uaSaysMac ? 'macOS' : uaSaysLinux ? 'Linux' : '?'} but userAgentData.platform is "${raw.uaData.platform}"`);
        }
        const uaChromeMajor = (raw.userAgent.match(/Chrome\/(\d+)/) || [])[1];
        const brandMajor = (raw.uaData.brands.find((b) => /Chromium/.test(b)) || '').split('/')[1];
        if (uaChromeMajor && brandMajor && uaChromeMajor !== brandMajor) {
            add('ua-ch-version-mismatch', 'high', `UA Chrome/${uaChromeMajor} vs Client Hints Chromium/${brandMajor}`);
        }
    } else if (/Chrome\//.test(raw.userAgent) && raw.isSecureContext) {
        add('ua-data-missing', 'medium', 'Chromium UA but navigator.userAgentData is absent in a secure context');
    }

    if ((uaSaysWindows && !/Win/.test(raw.platform)) ||
        (uaSaysMac && !/Mac/.test(raw.platform)) ||
        (uaSaysLinux && !/Linux/.test(raw.platform))) {
        add('platform-mismatch', 'high', `navigator.platform "${raw.platform}" contradicts the UA string`);
    }

    // A Windows Chrome renders through ANGLE/D3D11; an "OpenGL Engine" renderer
    // is macOS phrasing and cannot coexist with a Win32 platform.
    if (uaSaysWindows && renderer && /OpenGL Engine|Apple|Metal/i.test(renderer)) {
        add('webgl-platform-mismatch', 'high',
            `WebGL renderer "${renderer}" is macOS phrasing on a Windows browser`);
    }

    if (expected.cores && raw.hardwareConcurrency && raw.hardwareConcurrency !== expected.cores) {
        add('hardware-concurrency-mismatch', 'medium',
            `navigator.hardwareConcurrency reports ${raw.hardwareConcurrency} but this machine has ${expected.cores} cores — a spoofed constant, not a real value`);
    }

    if (/Firefox/.test(raw.userAgent) && raw.hasChromeObject) {
        add('engine-mismatch', 'high', 'Firefox UA on a Chromium engine');
    }

    return { raw, leaks };
}

/**
 * Renders an audit result as log lines.
 * @param {{raw: object, leaks: Array}} report
 * @returns {string[]}
 */
export function formatAudit(report) {
    const lines = [];
    const order = { high: 0, medium: 1, low: 2 };
    const sorted = [...report.leaks].sort((a, b) => order[a.severity] - order[b.severity]);

    if (!sorted.length) {
        lines.push('[Stealth] Fingerprint audit: no known leaks detected');
    } else {
        lines.push(`[Stealth] Fingerprint audit: ${sorted.length} issue(s)`);
        for (const leak of sorted) {
            lines.push(`[Stealth]   ${leak.severity.toUpperCase().padEnd(6)} ${leak.id}: ${leak.detail}`);
        }
    }
    lines.push(`[Stealth]   UA: ${report.raw.userAgent}`);
    lines.push(`[Stealth]   GPU: ${report.raw.webgl?.renderer || 'n/a'} | TZ: ${report.raw.timezone} | langs: ${report.raw.languages.join(',')}`);
    return lines;
}

export default { deriveIdentity, applyIdentity, applyLocale, auditFingerprint, formatAudit };
