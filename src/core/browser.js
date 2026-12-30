import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import UserAgent from 'user-agents';
import { deriveIdentity, applyIdentity, applyLocale, auditFingerprint, formatAudit } from './fingerprint.js';
import { installStealthEval } from './stealth-eval.js';
import { existsSync, readFileSync, rmSync, readdirSync, statSync } from 'fs';
import yaml from 'js-yaml';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import logger, { createScopedLogger } from '../utils/logger.js';
import appConfig from '../utils/config.js';
import LoginHandler from './login-handler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * The stealth plugin was written to disguise *headless Chromium with no GPU*.
 * Several of its evasions therefore replace real values with fixed fake ones,
 * and on a real headful Chrome those fakes are the lie that gets caught:
 *
 *  - webgl.vendor hardcodes "Intel Inc." / "Intel Iris OpenGL Engine", which is
 *    an Apple MacBook Pro GPU (the plugin's own docs say so). Reported from a
 *    Win32 navigator.platform with a D3D11 driver, it is a flat contradiction,
 *    and it is a constant every vendor fingerprints directly.
 *  - navigator.hardwareConcurrency pins 4 cores regardless of the machine.
 *
 * fingerprint.com identified this build as `puppeteer_stealth` /
 * `berstend/puppeteer-extra` on exactly these signals. Evasions that hide
 * automation (navigator.webdriver and friends) are kept; the ones that fake
 * hardware we genuinely have are dropped.
 */
const DEFAULT_DISABLED_EVASIONS = [
    'webgl.vendor',
    'navigator.hardwareConcurrency',
];

function buildStealthPlugin() {
    const plugin = StealthPlugin();
    const disabled = appConfig.get('stealth.disabled_evasions', DEFAULT_DISABLED_EVASIONS);

    if (Array.isArray(disabled)) {
        for (const name of disabled) {
            // The plugin stores evasion names unprefixed in enabledEvasions.
            plugin.enabledEvasions.delete(name);
        }
    }
    return plugin;
}

if (appConfig.get('stealth.stealth_plugin', true)) {
    puppeteer.use(buildStealthPlugin());
}

/**
 * Manages browser lifecycle, profile persistence, and stealth configuration.
 * Automatically detects installed browsers and prepares optimized launch arguments.
 */
class BrowserManager {
    /**
     * @param {object} config - Configuration object.
     * @param {string} [profileId='profile1'] - Unique identifier for the profile.
     */
    constructor(config, profileId = 'profile1') {
        this.config = config || {};
        this.profileId = profileId;
        this.logger = createScopedLogger(profileId);
        this.browser = null;
        this.page = null;
        this.userDataDir = null;
        this.userAgentString = null;
        this.identity = null;
        this.viewport = null;

        // Stealth knobs live under `stealth:` in default.yaml, but callers only
        // hand us `browser:`. Browser-level keys win so a profile can override.
        this.stealth = { ...(appConfig.get('stealth', {}) || {}), ...(this.config.stealth || {}) };
    }

    // --- Executable Detection ---

    /**
     * Searches for Microsoft Edge executable paths on Windows.
     * @returns {string|null} Path to msedge.exe or null if not found.
     */
    getEdgePath() {
        const possiblePaths = [
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
            process.env.LOCALAPPDATA + '\\Microsoft\\Edge\\Application\\msedge.exe'
        ];

        for (const path of possiblePaths) {
            if (existsSync(path)) return path;
        }
        return null;
    }

    /**
     * Searches for Brave Browser executable paths on Windows.
     * @returns {string|null} Path to brave.exe or null if not found.
     */
    getBravePath() {
        const possiblePaths = [
            'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
            'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
            process.env.LOCALAPPDATA + '\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'
        ];

        for (const path of possiblePaths) {
            if (existsSync(path)) return path;
        }
        return null;
    }

    /**
     * Searches for Google Chrome executable paths on Windows.
     * @returns {string|null} Path to chrome.exe or null if not found.
     */
    getChromePath() {
        const possiblePaths = [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe'
        ];

        for (const path of possiblePaths) {
            if (existsSync(path)) return path;
        }
        return null;
    }

    /**
     * Resolves the Servo (servoshell) executable.
     *
     * Servo is not Chromium-based and speaks WebDriver, not CDP, so puppeteer
     * cannot drive it; see the launch() branch for what this is good for.
     * There is no installer path to probe, so this reads SERVO_PATH / the
     * `browser.servo_path` config first and falls back to the usual
     * cargo release output.
     *
     * @returns {string|null} Path to servoshell.exe or null if not found.
     */
    getServoPath() {
        const possiblePaths = [
            this.config.servo_path,
            process.env.SERVO_PATH,
            path.join(os.homedir(), 'servo', 'target', 'release', 'servoshell.exe'),
            path.join(os.homedir(), 'servo', 'target', 'debug', 'servoshell.exe'),
        ].filter(Boolean);

        for (const candidate of possiblePaths) {
            if (existsSync(candidate)) return candidate;
        }
        return null;
    }

    /**
     * Searches for Mozilla Firefox executable paths on Windows.
     * @returns {string|null} Path to firefox.exe or null if not found.
     */
    getFirefoxPath() {
        const possiblePaths = [
            'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
            'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
            process.env.LOCALAPPDATA + '\\Mozilla Firefox\\firefox.exe'
        ];

        for (const path of possiblePaths) {
            if (existsSync(path)) return path;
        }
        return null;
    }

    // --- Lifecycle Management ---

    /**
     * Launches the browser with optimized arguments and stealth configuration.
     * @returns {Promise<import('puppeteer').Page>} The primary browser page.
     */
    async launch() {
        const browserType = this.config.browser_type || 'chromium';
        const emulation = this.config.emulation || {};
        const saveProfile = this.config.save_profile ?? true;

        let windowWidth = 600;
        let windowHeight = 850;

        if (emulation.mode === 'custom') {
            windowWidth = emulation.width || 600;
            windowHeight = emulation.height || 850;
            this.logger.info(`[Core] Viewport resolution: ${windowWidth}x${windowHeight}`);
        } else {
            this.logger.info('[Core] Device mode: Desktop (Default)');
        }

        // Initialize profile directory
        const tempDir = os.tmpdir();
        if (saveProfile) {
            this.userDataDir = path.join(tempDir, 'ganenblue-profiles', 'persistent', this.profileId);
            this.logger.info(`[Core] Using persistent profile: ${this.userDataDir}`);
        } else {
            // Unique ID to prevent file locking collisions between concurrent profiles
            const uniqueId = `${this.profileId}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
            this.userDataDir = path.join(tempDir, 'ganenblue-profiles', uniqueId);
            this.logger.info(`[Core] Launching with temporary profile: ${this.userDataDir}`);
        }

        const launchArgs = [
            '--disable-blink-features=AutomationControlled',
            '--disable-dev-shm-usage',
            `--window-size=${windowWidth},${windowHeight}`,

            // Component and extension optimizations
            '--disable-extensions',
            '--disable-component-extensions-with-background-pages',
            '--disable-default-apps',
            '--no-first-run',
            '--disable-sync',
            '--disable-component-update',
            '--disable-client-side-phishing-detection',

            // Security and popup suppression
            '--password-store=basic',
            '--disable-features=PasswordImport,PasswordSave,AutofillServerCommunication,Translate,OptimizationGuideModelDownloading,MediaRouter,PasswordManager,PasswordManagerOnboarding,PasswordLeakDetection,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,ThrottleDisplayNoneAndVisibilityHiddenFrame',
            '--no-default-browser-check',
            '--disable-infobars',
            // --disable-notifications is deliberately absent. It does not just
            // suppress the prompt, it removes the Notification global outright,
            // so a detector sees `typeof Notification === "undefined"` while
            // navigator.permissions.query({name:'notifications'}) still answers
            // "prompt" -- two sources disagreeing about one permission, which no
            // real Chrome ever does. That mismatch is exactly what
            // bot.sannysoft.com's "Permissions" row tests, and it failed on it.
            '--disable-save-password-bubble',
            '--mute-audio',

            // Graphics and hardware acceleration
            '--ignore-gpu-blocklist',
            '--override-software-rendering-list',
            '--enable-gpu-rasterization',
            '--enable-zero-copy',
            '--enable-parallel-downloading',

            // Background performance fixes
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding',
            '--disable-background-networking',

            // Process and memory management
            '--disable-ipc-flooding-protection',
            '--process-per-site',
            // --expose-gc was removed on purpose: it puts window.gc in the page,
            // which no shipping browser has. The Node-side gc() the controller
            // uses comes from node --expose-gc, not from this renderer flag.
            '--js-flags=--max-old-space-size=512',
            '--disable-new-id-entities-details',
            '--disable-checker-imaging',
        ];

        if (emulation.x !== undefined && emulation.y !== undefined) {
            launchArgs.push(`--window-position=${emulation.x},${emulation.y}`);
        }

        if (this.config.disable_sandbox) {
            launchArgs.push('--no-sandbox');
            // setuid sandbox is Linux-only; on Windows/macOS this flag is
            // unsupported and triggers Chrome's "unsupported command-line flag" banner.
            if (process.platform === 'linux') {
                launchArgs.push('--disable-setuid-sandbox');
            }
        }

        const launchOptions = {
            headless: this.config.headless ? 'new' : false,
            args: launchArgs,
            defaultViewport: null,
            ignoreDefaultArgs: ['--enable-automation'],
            userDataDir: this.userDataDir
        };

        // Determine executable path based on preference or auto-detection
        if (this.config.executable_path) {
            launchOptions.executablePath = this.config.executable_path;
            this.logger.info(`[Core] Browser executable: ${this.config.executable_path}`);
            if (this.config.executable_path.toLowerCase().includes('firefox')) {
                launchOptions.browser = 'firefox';
            }
        } else if (browserType === 'edge') {
            const edgePath = this.getEdgePath();
            if (edgePath) {
                launchOptions.executablePath = edgePath;
                this.logger.info('[Core] Browser: Microsoft Edge');
            } else {
                this.logger.warn('[Core] Browser detection: Edge not found (Falling back to Chromium)');
            }
        } else if (browserType === 'brave') {
            const bravePath = this.getBravePath();
            if (bravePath) {
                launchOptions.executablePath = bravePath;
                this.logger.info('[Core] Browser: Brave Browser');
            } else {
                this.logger.warn('[Core] Browser detection: Brave not found (Falling back to Chromium)');
            }
        } else if (browserType === 'chrome') {
            const chromePath = this.getChromePath();
            if (chromePath) {
                launchOptions.executablePath = chromePath;
                this.logger.info('[Core] Browser: Google Chrome');
            } else {
                this.logger.warn('[Core] Browser detection: Chrome not found (Falling back to Chromium)');
            }
        } else if (browserType === 'servo') {
            const servoPath = this.getServoPath();
            if (servoPath) {
                launchOptions.executablePath = servoPath;
                this.logger.info(`[Core] Browser: Servo (${servoPath})`);
                this.logger.warn('[Core] Servo speaks WebDriver, not CDP -- puppeteer.launch() will not attach. Expect a launch timeout.');
            } else {
                this.logger.warn('[Core] Browser detection: Servo not found (Falling back to Chromium)');
            }
        } else if (browserType === 'firefox') {
            const firefoxPath = this.getFirefoxPath();
            if (firefoxPath) {
                launchOptions.executablePath = firefoxPath;
                launchOptions.browser = 'firefox';
                this.logger.info('[Core] Browser: Mozilla Firefox');
            } else {
                this.logger.warn('[Core] Browser detection: Firefox not found (Falling back to Chromium)');
            }
        }

        this.browser = await puppeteer.launch(launchOptions);

        const pages = await this.browser.pages();
        this.page = pages.length > 0 ? pages[0] : await this.browser.newPage();

        this.applyStealthEval(this.page);
        await this.applyStealthIdentity(this.page);

        if (this.stealth.audit_fingerprint !== false) {
            await this.runFingerprintAudit(this.page);
        }

        return this.page;
    }

    /**
     * Strips the `pptr:evaluate;<local path>` marker puppeteer stamps onto every
     * evaluated function, and optionally moves evaluates into the isolated
     * realm. Must run before the first evaluate on a page.
     *
     * @param {import('puppeteer').Page} page
     */
    applyStealthEval(page) {
        if (this.stealth.cloak_evaluate === false) return;
        installStealthEval(page, {
            sourceUrl: this.stealth.eval_source_url || '',
            isolated: this.stealth.isolated_evaluate === true,
            logger: this.logger,
        });
    }

    /**
     * Gives the page one coherent identity.
     *
     * The old behaviour — pasting a random UA from the `user-agents` dataset
     * over a real Chrome build — made things worse, not better: the string
     * contradicted navigator.platform, the Client Hints headers, the WebGL
     * renderer and often the engine itself. Detectors weight that disagreement
     * far more heavily than an ordinary, unmodified UA.
     *
     * Default is therefore the browser's own UA with the headless marker
     * stripped. `stealth.user_agent_mode: random` restores the old behaviour
     * for anyone who wants it, but the Client Hints metadata is rebuilt to
     * match whatever string is chosen.
     *
     * @param {import('puppeteer').Page} page
     */
    async applyStealthIdentity(page) {
        if (!page) return;

        const legacyRandom = this.stealth.randomize_user_agent === true;
        const mode = this.stealth.user_agent_mode || (legacyRandom ? 'random' : 'real');

        let sourceUA;
        try {
            sourceUA = await this.browser.userAgent();
        } catch {
            sourceUA = null;
        }

        if (mode === 'random') {
            const candidate = new UserAgent({ deviceCategory: 'desktop' }).toString();
            const realIsChromium = /Chrome\//.test(sourceUA || '');
            // Only accept a random UA from the same engine family — a Firefox or
            // Safari string on a Chromium build is self-refuting.
            if (!realIsChromium || /Chrome\//.test(candidate)) {
                sourceUA = candidate;
            } else {
                this.logger.warn('[Stealth] Discarded a non-Chromium random UA (engine mismatch would be detectable)');
            }
        }

        if (!sourceUA) {
            this.logger.warn('[Stealth] Could not resolve a user agent — leaving the browser default in place');
            return;
        }

        this.identity = deriveIdentity(sourceUA);
        this.userAgentString = this.identity.userAgent;

        await applyIdentity(page, this.identity);
        await applyLocale(page, {
            timezone: this.stealth.timezone,
            locale: this.stealth.locale,
        });

        this.logger.info(`[Core] User Agent applied (${mode}): ${this.userAgentString}`);
    }

    /**
     * Runs the in-page leak audit and logs what a detector would see. Cheap,
     * runs once per launch, and turns stealth from guesswork into something
     * observable.
     *
     * @param {import('puppeteer').Page} page
     * @returns {Promise<object|null>} The audit report, or null if it could not run.
     */
    async runFingerprintAudit(page) {
        try {
            const report = await auditFingerprint(page, { cores: os.cpus().length });
            const high = report.leaks.filter((l) => l.severity === 'high');
            for (const line of formatAudit(report)) {
                if (high.length) this.logger.warn(line);
                else this.logger.info(line);
            }
            return report;
        } catch (error) {
            this.logger.debug(`[Stealth] Fingerprint audit skipped: ${error.message}`);
            return null;
        }
    }

    /**
     * Re-acquires a usable page after the main frame detached — renderer crash,
     * tab discard, or GPU process loss when Windows locks the screen. A detached
     * Frame can never be reattached, so the only recovery is a brand new page.
     * The login session survives because cookies live in the user data dir.
     *
     * @param {string} [url] - Page to restore after the swap.
     * @returns {Promise<import('puppeteer').Page|null>} New page, or null if the browser itself is gone.
     */
    async recoverPage(url = 'https://game.granbluefantasy.jp/') {
        const connected = typeof this.browser?.connected === 'boolean'
            ? this.browser.connected
            : this.browser?.isConnected?.();

        if (!connected) {
            this.logger.error('[Recovery] Browser disconnected — relaunch required');
            return null;
        }

        this.logger.warn('[Recovery] Opening a replacement page');
        const stale = this.page;

        try {
            const page = await this.browser.newPage();
            this.applyStealthEval(page);

            // Reapply the same identity, not just the UA string — a replacement
            // page that reports different Client Hints than the one before it is
            // a mismatch the server can see across a single session.
            if (this.identity) {
                await applyIdentity(page, this.identity);
                await applyLocale(page, { timezone: this.stealth.timezone, locale: this.stealth.locale });
            } else if (this.userAgentString) {
                await page.setUserAgent(this.userAgentString);
            }
            if (this.viewport) await page.setViewport(this.viewport);

            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
            this.page = page;
        } catch (error) {
            this.logger.error(`[Recovery] Failed to open replacement page: ${error.message}`);
            return null;
        }

        // Closed last so the profile is never left with zero pages
        if (stale && stale !== this.page) {
            await stale.close({ runBeforeUnload: false }).catch(() => { });
        }

        return this.page;
    }

    /**
     * Sets the browser viewport dimensions.
     * @param {number} width - Target width.
     * @param {number} height - Target height.
     */
    async setViewport(width, height) {
        this.viewport = { width, height }; // Remembered so recoverPage() can restore it
        if (this.page) {
            await this.page.setViewport(this.viewport);
        }
    }

    /**
     * Navigates to the specified URL and initiates auto-login.
     * @param {string} url - Target game URL.
     */
    async navigateAndLogin(url) {
        if (!this.page) throw new Error('Browser not launched. Call launch() first.');

        try {
            await this.page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            });
        } catch (error) {
            this.logger.error(`[Error] Core: Navigation failure (${error.message})`);
            return false;
        }

        // Perform login if credentials exist for the current profile
        try {
            const credentials = this.loadCredentials();
            if (credentials && credentials.mobage) {
                const loginHandler = new LoginHandler(this.page, this.logger);
                await loginHandler.performLogin(credentials.mobage);
            }
        } catch (error) {
            this.logger.warn(`[Warn] Core: Auto-login bypassed (${error.message})`);
        }
    }

    /**
     * Loads game credentials from the local YAML storage.
     * @returns {object|null} Credential object or null if not found.
     */
    loadCredentials() {
        const credPath = path.join(__dirname, '../../config/credentials.yaml');
        if (!existsSync(credPath)) return null;

        try {
            const fileContents = readFileSync(credPath, 'utf8');
            const data = yaml.load(fileContents);

            if (data && data.profiles) {
                if (data.profiles[this.profileId]) {
                    return { mobage: data.profiles[this.profileId] };
                }
                // Legacy profile mapping
                const legacyMap = { 'p1': 'profile1', 'p2': 'profile2' };
                const legacyKey = legacyMap[this.profileId];
                if (legacyKey && data.profiles[legacyKey]) {
                    return { mobage: data.profiles[legacyKey] };
                }
                this.logger.warn(`[Warn] Storage: No credentials found for profile '${this.profileId}'`);
                return null;
            }
            // Support flat format: { mobage: { email, password } }
            if (data && data.mobage) return data;
            this.logger.warn('[Warn] Storage: credentials.yaml format unrecognized — expected profiles.<id> or mobage key');
            return null;
        } catch (error) {
            this.logger.error(`[Error] Storage: Credential load failure (${error.message})`);
            return null;
        }
    }

    /**
     * Closes the browser and purges temporary profile data unless persistence is enabled.
     */
    async close() {
        if (this.browser) {
            await this.browser.close();
            this.browser = null;
        }

        if (this.config.save_profile) {
            this.logger.info(`[Core] Keeping profile (save_profile enabled): ${this.userDataDir}`);
            return;
        }

        if (this.userDataDir && existsSync(this.userDataDir)) {
            try {
                rmSync(this.userDataDir, { recursive: true, force: true });
                this.logger.info(`[Core] Profile directory purged: ${this.userDataDir}`);
            } catch (e) {
                this.logger.warn(`[Warn] Core: Profile purge failure (${e.message})`);
            }
        }
    }

    /**
     * Scans and deletes orphaned profile directories older than 24 hours.
     */
    static cleanupOldProfiles() {
        try {
            const tempDir = os.tmpdir();
            const profilesDir = path.join(tempDir, 'ganenblue-profiles');

            if (!existsSync(profilesDir)) return;

            const entries = readdirSync(profilesDir, { withFileTypes: true });
            const cutoffTime = Date.now() - (24 * 60 * 60 * 1000);

            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const fullPath = path.join(profilesDir, entry.name);
                try {
                    const stat = statSync(fullPath);
                    if (stat.mtimeMs < cutoffTime) {
                        rmSync(fullPath, { recursive: true, force: true });
                        logger.info(`[System] Cleaned up old profile: ${fullPath}`);
                    }
                } catch (e) {
                    logger.warn(`[System] Could not clean ${fullPath}: ${e.message}`);
                }
            }
        } catch (e) {
            logger.warn(`[System] Cleanup warning: ${e.message}`);
        }
    }
}

export default BrowserManager;

