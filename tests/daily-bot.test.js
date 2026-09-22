import { jest, describe, test, expect } from '@jest/globals';
import DailyBot, { resolveDailyQuests } from '../src/bot/daily-bot.js';

const QUESTS = [
    { id: 'hard', name: 'Hard', url: 'https://game.granbluefantasy.jp/#quest/supporter/305261/28', enabled: true },
    { id: 'omega_pro', name: 'Omega Pro', url: 'https://game.granbluefantasy.jp/#quest/supporter/305441/28/0/18', enabled: false },
    { id: 'clash_pro', name: 'Clash Pro', url: 'https://game.granbluefantasy.jp/#quest/supporter/103991/28' },
    { id: 'broken', name: 'No URL' },
];

describe('resolveDailyQuests', () => {
    test('keeps enabled entries when no selection is given', () => {
        expect(resolveDailyQuests(QUESTS).map((q) => q.id)).toEqual(['hard', 'clash_pro']);
    });

    test('an explicit selection overrides the enabled flag', () => {
        expect(resolveDailyQuests(QUESTS, ['omega_pro']).map((q) => q.id)).toEqual(['omega_pro']);
    });

    test('selection keeps config order and drops unknown ids', () => {
        const ids = resolveDailyQuests(QUESTS, ['clash_pro', 'hard', 'nope']).map((q) => q.id);
        expect(ids).toEqual(['hard', 'clash_pro']);
    });

    test('entries without a URL are never runnable', () => {
        expect(resolveDailyQuests(QUESTS, ['broken'])).toEqual([]);
    });

    test('an empty selection falls back to the enabled entries', () => {
        expect(resolveDailyQuests(QUESTS, []).map((q) => q.id)).toEqual(['hard', 'clash_pro']);
    });

    test('handles a missing or non-array list', () => {
        expect(resolveDailyQuests(undefined)).toEqual([]);
        expect(resolveDailyQuests(null, ['hard'])).toEqual([]);
    });
});

describe('DailyBot.dismissErrorPopup', () => {
    const ERROR_TEXT = 'エラーコード：B-001-04930  通信エラー';

    // Both the game's error popup and the CAPTCHA popup use
    // .pop-usual.common-pop-error.pop-show — only the header text differs.
    function makeBot({ popup = true, header = 'エラー', body = ERROR_TEXT } = {}) {
        const page = { on() { }, off() { }, url: () => 'https://game.granbluefantasy.jp/' };
        const bot = new DailyBot(page, { quests: ['hard'], turboMode: false, blockResources: false });

        bot.controller.elementExists = jest.fn(async (sel) =>
            sel.includes('pop-error') || sel.includes('common-pop-error') ? popup : false,
        );
        bot.controller.getText = jest.fn(async (sel) =>
            sel.includes('popup-header') ? header : body,
        );
        bot.controller.clickSafe = jest.fn(async () => { });
        bot.controller.clearClickCache = jest.fn();
        bot.controller.reloadHard = jest.fn(async () => { });
        bot.controller.stop = async () => { };
        bot.pause = jest.fn();
        return bot;
    }

    test('clicks the popup OK button and returns its text', async () => {
        const bot = makeBot();
        // Popup disappears once OK is clicked.
        bot.controller.clickSafe = jest.fn(async () => {
            bot.controller.elementExists = jest.fn(async () => false);
        });

        const result = await bot.dismissErrorPopup(100);
        expect(result).toContain('B-001-04930');
        expect(bot.controller.clickSafe).toHaveBeenCalledTimes(1);
        expect(bot.controller.clickSafe.mock.calls[0][0]).toContain('.btn-usual-ok');
        expect(bot.controller.reloadHard).not.toHaveBeenCalled();
    });

    test('leaves the CAPTCHA popup alone and reports it', async () => {
        const bot = makeBot({ header: 'Access Verification' });
        expect(await bot.dismissErrorPopup(100)).toBe('captcha');
        expect(bot.controller.clickSafe).not.toHaveBeenCalled();
        expect(bot.pause).toHaveBeenCalledTimes(1);
    });

    test('returns null when no popup is present', async () => {
        const bot = makeBot({ popup: false });
        expect(await bot.dismissErrorPopup(100)).toBeNull();
        expect(bot.controller.clickSafe).not.toHaveBeenCalled();
    });

    test('hard reloads when the popup survives the OK click', async () => {
        const bot = makeBot();
        expect(await bot.dismissErrorPopup(100)).toContain('B-001-04930');
        expect(bot.controller.reloadHard).toHaveBeenCalledTimes(1);
    });
});
