import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import {
    computeRate,
    averageBattleTime,
    applyPerformanceOptions,
    checkBattleCaptcha,
    parseRewardChests,
    recoverIfDetached,
} from '../src/bot/bot-common.js';

describe('computeRate', () => {
    test('returns 0.0/h when startTime is missing', () => {
        expect(computeRate(null, 5)).toBe('0.0/h');
        expect(computeRate(undefined, 5)).toBe('0.0/h');
    });

    test('returns 0.0/h for zero completions', () => {
        expect(computeRate(Date.now() - 3_600_000, 0)).toBe('0.0/h');
    });

    test('computes completions per hour', () => {
        // started exactly 2h ago, 10 done -> 5.0/h
        expect(computeRate(Date.now() - 2 * 3_600_000, 10)).toBe('5.0/h');
    });

    test('does not divide by zero for a just-started session', () => {
        // startTime === now -> uptime 0 -> guarded
        expect(computeRate(Date.now(), 3)).toBe('0.0/h');
    });
});

describe('averageBattleTime', () => {
    test('returns 0 for empty', () => {
        expect(averageBattleTime([])).toBe(0);
        expect(averageBattleTime()).toBe(0);
    });

    test('rounds the mean', () => {
        expect(averageBattleTime([100, 200, 301])).toBe(200); // 200.33 -> 200
    });
});

describe('applyPerformanceOptions', () => {
    let controller;
    let logger;

    beforeEach(() => {
        controller = {
            enableResourceBlocking: jest.fn().mockResolvedValue(),
            enableTurboCSS: jest.fn().mockResolvedValue(),
            setRecoveryHandler: jest.fn(),
            perfPrefs: { blockResources: false, turbo: false },
        };
        logger = { info: jest.fn(), warn: jest.fn() };
    });

    test('honors explicit blockResources=true and turboMode=true', () => {
        applyPerformanceOptions({ controller, logger, options: { blockResources: true, turboMode: true } });
        expect(controller.enableResourceBlocking).toHaveBeenCalledTimes(1);
        expect(controller.enableTurboCSS).toHaveBeenCalledTimes(1);
    });

    test('skips resource blocking when explicitly false', () => {
        applyPerformanceOptions({ controller, logger, options: { blockResources: false, turboMode: false } });
        expect(controller.enableResourceBlocking).not.toHaveBeenCalled();
        expect(controller.enableTurboCSS).not.toHaveBeenCalled();
    });

    test('records the toggles so a post-detach rebind can replay them', () => {
        applyPerformanceOptions({ controller, logger, options: { blockResources: true, turboMode: false } });
        expect(controller.perfPrefs).toEqual({ blockResources: true, turbo: false });
    });

    test('passes the recovery handler through to the controller', () => {
        const onRecover = jest.fn();
        applyPerformanceOptions({ controller, logger, options: { onRecover } });
        expect(controller.setRecoveryHandler).toHaveBeenCalledWith(onRecover);
    });
});

describe('recoverIfDetached', () => {
    function makeBot({ detached, recovered }) {
        return {
            logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
            controller: {
                isDetachedError: jest.fn().mockReturnValue(detached),
                recover: jest.fn().mockResolvedValue(recovered),
            },
        };
    }

    test('ignores errors that are not frame detachments', async () => {
        const bot = makeBot({ detached: false, recovered: true });
        await expect(recoverIfDetached(bot, new Error('Navigation timeout'))).resolves.toBe(false);
        expect(bot.controller.recover).not.toHaveBeenCalled();
    });

    test('rebinds and reports success on a detached frame', async () => {
        const bot = makeBot({ detached: true, recovered: true });
        await expect(recoverIfDetached(bot, new Error('DETACHED_FRAME'))).resolves.toBe(true);
        expect(bot.controller.recover).toHaveBeenCalledTimes(1);
    });

    test('reports failure when no replacement page could be acquired', async () => {
        const bot = makeBot({ detached: true, recovered: false });
        await expect(recoverIfDetached(bot, new Error('DETACHED_FRAME'))).resolves.toBe(false);
    });
});

describe('parseRewardChests', () => {
    function makeBot() {
        return {
            redChests: 0,
            blueChests: 0,
            goldBricks: 0,
            _lastProcessedRewardsHash: null,
            logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
        };
    }

    const rewards = {
        reward_list: {
            4: { 0: { name: 'Fire Orb' }, 1: { name: 'Water Orb' } },
            11: { 0: { name: 'Gold Brick', count: '1' } },
        },
    };

    test('counts red chests, blue chests and gold bricks', () => {
        const bot = makeBot();
        const added = parseRewardChests(bot, rewards);
        expect(added).toEqual({ red: 2, blue: 1, bricks: 1 });
        expect(bot.redChests).toBe(2);
        expect(bot.blueChests).toBe(1);
        expect(bot.goldBricks).toBe(1);
    });

    test('ignores a duplicate payload', () => {
        const bot = makeBot();
        parseRewardChests(bot, rewards);
        expect(parseRewardChests(bot, rewards)).toBeNull();
        expect(bot.redChests).toBe(2);
        expect(bot.goldBricks).toBe(1);
    });

    test('returns null when rewards or reward_list are missing', () => {
        const bot = makeBot();
        expect(parseRewardChests(bot, null)).toBeNull();
        expect(parseRewardChests(bot, {})).toBeNull();
        expect(bot.logger.warn).toHaveBeenCalledTimes(1); // only the {} case warns
    });
});

describe('checkBattleCaptcha', () => {
    function makeBot({ popup, header }) {
        return {
            profileId: 'p1',
            logger: { error: jest.fn(), debug: jest.fn() },
            pause: jest.fn(),
            controller: {
                elementExists: jest.fn().mockResolvedValue(popup),
                getText: jest.fn().mockResolvedValue(header),
            },
        };
    }

    test('detects the Access Verification captcha and pauses', async () => {
        const bot = makeBot({ popup: true, header: 'Access Verification required' });
        const result = await checkBattleCaptcha(bot);
        expect(result).toBe(true);
        expect(bot.pause).toHaveBeenCalledTimes(1);
    });

    test('returns false when no popup present', async () => {
        const bot = makeBot({ popup: false, header: '' });
        expect(await checkBattleCaptcha(bot)).toBe(false);
        expect(bot.pause).not.toHaveBeenCalled();
    });

    test('returns false for an unrelated popup header', async () => {
        const bot = makeBot({ popup: true, header: 'Some other dialog' });
        expect(await checkBattleCaptcha(bot)).toBe(false);
        expect(bot.pause).not.toHaveBeenCalled();
    });
});
