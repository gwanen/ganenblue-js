import { jest } from '@jest/globals';
import PageController from '../src/core/page-controller.js';
import memoryWatchdog from '../src/utils/memory-watchdog.js';

/**
 * These pin the three memory fixes that are easy to silently undo:
 *
 *  - triggerGC must collect the RENDERER heap over CDP. It used to call
 *    global.gc(), which is gated on --expose-gc (no npm script passes it, so it
 *    was a permanent no-op) and collects Node's heap, not the page's.
 *  - reloadHard must NOT clear the HTTP cache. The reload already drops the page
 *    context; wiping the cache on top of it forces a full re-download and
 *    re-parse of the SPA, on a path that runs on every recovery.
 *  - the watchdog must be able to read renderer metrics, not just
 *    process.memoryUsage(), which for a browser bot is the small half.
 *
 * Methods are called against stubs: the real constructor starts a
 * NetworkListener and a CDP session against a live page.
 */
function stubController(send) {
    return {
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn() },
        _cdpClient: null,
        getCDPClient: async () => ({ send }),
    };
}

describe('triggerGC', () => {
    test('collects the renderer heap over CDP', async () => {
        const send = jest.fn().mockResolvedValue({});
        const stub = stubController(send);

        await PageController.prototype.triggerGC.call(stub);

        expect(send).toHaveBeenCalledWith('HeapProfiler.collectGarbage');
    });

    test('does not depend on global.gc', async () => {
        const send = jest.fn().mockResolvedValue({});
        const stub = stubController(send);
        const originalGc = global.gc;
        delete global.gc;

        try {
            await PageController.prototype.triggerGC.call(stub);
            expect(send).toHaveBeenCalledWith('HeapProfiler.collectGarbage');
        } finally {
            if (originalGc) global.gc = originalGc;
        }
    });

    test('a dead renderer is swallowed and drops the cached CDP session', async () => {
        const send = jest.fn().mockRejectedValue(new Error('Session closed'));
        const stub = stubController(send);
        stub._cdpClient = {};

        await expect(PageController.prototype.triggerGC.call(stub)).resolves.toBeUndefined();
        expect(stub._cdpClient).toBeNull();
    });
});

describe('getRendererMemory', () => {
    test('maps the CDP performance counters', async () => {
        const send = jest.fn(async (method) => {
            if (method === 'Performance.getMetrics') {
                return {
                    metrics: [
                        { name: 'JSHeapUsedSize', value: 1000 },
                        { name: 'JSHeapTotalSize', value: 2000 },
                        { name: 'Documents', value: 3 },
                        { name: 'Nodes', value: 400 },
                        { name: 'JSEventListeners', value: 50 },
                    ],
                };
            }
            return {};
        });

        const metrics = await PageController.prototype.getRendererMemory.call(stubController(send));

        expect(metrics).toEqual({
            jsHeapUsed: 1000,
            jsHeapTotal: 2000,
            documents: 3,
            nodes: 400,
            listeners: 50,
        });
    });

    test('returns null rather than throwing when the renderer is gone', async () => {
        const send = jest.fn().mockRejectedValue(new Error('Target closed'));

        const metrics = await PageController.prototype.getRendererMemory.call(stubController(send));

        expect(metrics).toBeNull();
    });
});

describe('reloadHard', () => {
    test('does not clear the HTTP cache', async () => {
        const clearBrowserCache = jest.fn();
        const stub = {
            logger: { info: jest.fn(), debug: jest.fn() },
            clearClickCache: jest.fn(),
            clearBrowserCache,
            waitForFrameStable: jest.fn().mockResolvedValue(undefined),
            page: { reload: jest.fn().mockResolvedValue(undefined) },
        };

        await PageController.prototype.reloadHard.call(stub);

        expect(stub.page.reload).toHaveBeenCalled();
        expect(clearBrowserCache).not.toHaveBeenCalled();
    });
});

describe('MemoryWatchdog renderer sources', () => {
    afterEach(() => {
        memoryWatchdog.rendererSources.clear();
    });

    test('collects from every registered renderer, keyed by profile', async () => {
        memoryWatchdog.registerRenderer('p1', async () => ({ jsHeapUsed: 1 }));
        memoryWatchdog.registerRenderer('p2', async () => ({ jsHeapUsed: 2 }));

        await expect(memoryWatchdog.collectRenderers()).resolves.toEqual({
            p1: { jsHeapUsed: 1 },
            p2: { jsHeapUsed: 2 },
        });
    });

    test('one failing renderer does not hide the others', async () => {
        memoryWatchdog.registerRenderer('p1', async () => { throw new Error('mid-relaunch'); });
        memoryWatchdog.registerRenderer('p2', async () => ({ jsHeapUsed: 2 }));

        await expect(memoryWatchdog.collectRenderers()).resolves.toEqual({
            p2: { jsHeapUsed: 2 },
        });
    });

    test('unregister removes the source', async () => {
        memoryWatchdog.registerRenderer('p1', async () => ({ jsHeapUsed: 1 }));
        memoryWatchdog.unregisterRenderer('p1');

        await expect(memoryWatchdog.collectRenderers()).resolves.toEqual({});
    });

    test('logStats survives having no renderers registered', async () => {
        await expect(memoryWatchdog.logStats()).resolves.toBeUndefined();
    });
});
