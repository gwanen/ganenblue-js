import logger from './logger.js';

const MB = 1024 * 1024;
const toMB = (bytes) => (bytes / MB).toFixed(2);

/**
 * Tracks memory usage and logs it periodically to surface long-term leaks.
 *
 * Reports two sides separately:
 *  - the Node/Electron process, via `process.memoryUsage()`;
 *  - every registered renderer, via CDP (see `PageController.getRendererMemory`).
 *
 * The renderer half is the point. This class used to log only
 * `process.memoryUsage()`, which for a browser bot is the small half — the
 * page's JS heap and its retained DOM live in another process, so the numbers
 * could sit flat while the thing that was actually growing went unmeasured.
 */
class MemoryWatchdog {
    /**
     * @param {number} [intervalMinutes=15] - Frequency of memory checks in minutes.
     */
    constructor(intervalMinutes = 15) {
        this.interval = intervalMinutes * 60 * 1000;
        this.timer = null;
        this.records = [];

        /** @type {Map<string, () => Promise<object|null>>} */
        this.rendererSources = new Map();
    }

    /**
     * Registers a renderer metrics provider, keyed by profile id.
     * Re-registering the same key replaces the old provider.
     * @param {string} id - Profile identifier, used as the log label.
     * @param {() => Promise<object|null>} read - Returns renderer byte/count metrics.
     */
    registerRenderer(id, read) {
        if (typeof read !== 'function') return;
        this.rendererSources.set(id, read);
    }

    /**
     * Removes a renderer metrics provider.
     * @param {string} id - Profile identifier passed to registerRenderer.
     */
    unregisterRenderer(id) {
        this.rendererSources.delete(id);
    }

    /**
     * Starts the memory watchdog timer.
     */
    start() {
        if (this.timer) return;

        logger.info(`[Memory] Watchdog started (Interval: ${this.interval / 1000 / 60}m)`);
        this.timer = setInterval(() => { this.logStats().catch(() => { }); }, this.interval);
        this.logStats().catch(() => { }); // Initial log
    }

    /**
     * Stops the memory watchdog timer.
     */
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
            logger.info('[Memory] Watchdog stopped');
        }
    }

    /**
     * Collects metrics from every registered renderer.
     * A source that throws or returns null is skipped, never fatal — a profile
     * can be mid-relaunch while another is running normally.
     * @returns {Promise<Record<string, object>>} Metrics keyed by profile id.
     * @private
     */
    async collectRenderers() {
        const out = {};

        await Promise.all(
            [...this.rendererSources.entries()].map(async ([id, read]) => {
                try {
                    const metrics = await read();
                    if (metrics) out[id] = metrics;
                } catch {
                    /* renderer gone or mid-recovery — omit it from this sample */
                }
            })
        );

        return out;
    }

    /**
     * Captures and logs current memory statistics for the process and renderers.
     * Triggers a warning if either heap exceeds a critical threshold.
     * @private
     */
    async logStats() {
        const memoryUsage = process.memoryUsage();
        const rss = toMB(memoryUsage.rss);
        const heapTotal = toMB(memoryUsage.heapTotal);
        const heapUsed = toMB(memoryUsage.heapUsed);
        const external = toMB(memoryUsage.external);

        const renderers = await this.collectRenderers();

        this.records.push({
            timestamp: new Date().toISOString(),
            rss: `${rss} MB`,
            heapTotal: `${heapTotal} MB`,
            heapUsed: `${heapUsed} MB`,
            external: `${external} MB`,
            renderers
        });
        if (this.records.length > 100) this.records.shift();

        logger.info(`[Memory] Process: RSS ${rss}MB | Heap ${heapUsed}/${heapTotal}MB | Ext ${external}MB`);

        for (const [id, m] of Object.entries(renderers)) {
            logger.info(
                `[Memory] Renderer ${id}: Heap ${toMB(m.jsHeapUsed)}/${toMB(m.jsHeapTotal)}MB | ` +
                `Nodes ${m.nodes} | Listeners ${m.listeners} | Docs ${m.documents}`
            );

            if (m.jsHeapUsed > 400 * MB) {
                logger.warn(`[Memory] Renderer ${id}: high JS heap (${toMB(m.jsHeapUsed)}MB)`);
            }
            // A climbing Documents count is the signature of detached-document
            // leaks from repeated SPA reloads: the old document is retained by
            // something that outlived it, so it never gets collected.
            if (m.documents > 20) {
                logger.warn(`[Memory] Renderer ${id}: ${m.documents} documents retained (detached document leak?)`);
            }
        }

        if (parseFloat(heapUsed) > 500) {
            logger.warn(`[Memory] High heap usage detected: ${heapUsed}MB`);
        }
    }

    /**
     * Returns the accumulated history of memory snapshots.
     * @returns {Array<object>} List of memory statistic objects.
     */
    getHistory() {
        return this.records;
    }
}

export default new MemoryWatchdog();
