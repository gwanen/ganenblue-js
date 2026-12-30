import { jest, describe, test, expect } from '@jest/globals';
import DailyBot, {
    resolveDailyQuests,
    questAttemptCap,
    questIdFromUrl,
    classifyProQuestRows,
    classifySkipQuestList,
    applyProQuestStates,
} from '../src/bot/daily-bot.js';

const QUESTS = [
    { id: 'hard', name: 'Hard', url: 'https://game.granbluefantasy.jp/#quest/supporter/305261/28', enabled: true },
    { id: 'omega_pro', name: 'Omega Pro', url: 'https://game.granbluefantasy.jp/#quest/supporter/305441/28/0/18', enabled: false },
    { id: 'clash_pro', name: 'Clash Pro', url: 'https://game.granbluefantasy.jp/#quest/supporter/103991/28' },
    { id: 'broken', name: 'No URL' },
];

describe('questAttemptCap', () => {
    test('the live skips-left reading wins over config', () => {
        // A skip campaign raises the game's cap (1/day -> 3/day); the config
        // value is the off-campaign default and must not hold it back.
        expect(questAttemptCap({ max_attempts: 1 }, 20, 3)).toBe(3);
        expect(questAttemptCap({ max_attempts: 3 }, 20, 1)).toBe(1);
    });

    test('uses the quest max_attempts when there is no live reading', () => {
        expect(questAttemptCap({ max_attempts: 3 }, 20)).toBe(3);
        expect(questAttemptCap({ max_attempts: '1' }, 20, null)).toBe(1);
        expect(questAttemptCap({ max_attempts: 2 }, 20, 0)).toBe(2);
    });

    test('falls back to the global cap when absent or unusable', () => {
        expect(questAttemptCap({}, 20)).toBe(20);
        expect(questAttemptCap({ max_attempts: 0 }, 20)).toBe(20);
        expect(questAttemptCap({ max_attempts: -2 }, 20)).toBe(20);
        expect(questAttemptCap({ max_attempts: 'many' }, 20)).toBe(20);
        expect(questAttemptCap(null, 20)).toBe(20);
    });
});

describe('questIdFromUrl', () => {
    test('pulls the quest id out of a supporter URL', () => {
        expect(questIdFromUrl('https://game.granbluefantasy.jp/#quest/supporter/305441/28/0/18')).toBe('305441');
        expect(questIdFromUrl('https://game.granbluefantasy.jp/#quest/supporter/103951/28')).toBe('103951');
    });

    test('returns null for anything else', () => {
        expect(questIdFromUrl('https://game.granbluefantasy.jp/#quest/extra')).toBeNull();
        expect(questIdFromUrl(undefined)).toBeNull();
    });
});

describe('classifySkipQuestList', () => {
    const LIST = [
        { questId: '305441', name: 'Omega Pro', remaining: 3, max: 3, canSkip: true, isOpen: true },
        { questId: '103951', name: 'Showdown Pro', remaining: 0, max: 1, canSkip: true, isOpen: true },
        { questId: '305561', name: 'Regalia Pro', remaining: 3, max: 3, canSkip: true, isOpen: false },
    ];

    test('keeps the campaign-raised budget as remaining', () => {
        expect(classifySkipQuestList(LIST).get('305441')).toEqual({
            name: 'Omega Pro', remaining: 3, max: 3, exhausted: false, locked: false,
        });
    });

    test('no skips left is exhausted', () => {
        expect(classifySkipQuestList(LIST).get('103951')).toMatchObject({ exhausted: true, remaining: 0 });
    });

    test('an unopened quest is locked, not exhausted', () => {
        expect(classifySkipQuestList(LIST).get('305561')).toMatchObject({ locked: true, exhausted: false });
    });
});

describe('classifyProQuestRows', () => {
    const ROWS = [
        { questId: '305441', name: 'Omega Pro', maskText: '\n  You have reached the daily limit.\n', disabled: true, hasError: true },
        { questId: '305561', name: 'Regalia Pro', maskText: '', disabled: true, hasError: false },
        { questId: '103951', name: 'Showdown Pro', maskText: '', disabled: false, hasError: false },
    ];

    test('the daily-limit mask marks a quest spent', () => {
        expect(classifyProQuestRows(ROWS).get('305441')).toMatchObject({ exhausted: true, locked: false });
    });

    test('disabled without the mask is locked, not spent', () => {
        expect(classifyProQuestRows(ROWS).get('305561')).toMatchObject({ exhausted: false, locked: true });
    });

    test('a plain banner is runnable', () => {
        expect(classifyProQuestRows(ROWS).get('103951')).toMatchObject({ exhausted: false, locked: false });
    });

    test('carries the live budget off the start button', () => {
        // The banner's .btn-set-quest holds data-limited_count (skips LEFT)
        // and data-max-limited-count (campaign cap), so the markup path is a
        // full substitute for the XHR, not just a spent/not-spent flag.
        const states = classifyProQuestRows([
            { questId: '305261', name: 'Hard+ Pro', maskText: '', disabled: false, hasError: false, remaining: 2, max: 3 },
        ]);
        expect(states.get('305261')).toMatchObject({ remaining: 2, max: 3, exhausted: false, locked: false });
    });

    test('a zero budget is spent even without the mask', () => {
        const states = classifyProQuestRows([
            { questId: '305301', name: 'Angel Halo Pro', maskText: '', disabled: false, hasError: false, remaining: 0, max: 3 },
        ]);
        expect(states.get('305301')).toMatchObject({ exhausted: true });
    });

    test('a spent banner has no budget attributes and stays spent', () => {
        const states = classifyProQuestRows([
            { questId: '104191', name: 'Island Materials Quest Pro', maskText: 'You have reached the daily limit.', disabled: true, hasError: true, remaining: null, max: null },
        ]);
        expect(states.get('104191')).toMatchObject({ exhausted: true });
        expect(states.get('104191').remaining).toBeUndefined();
    });
});

describe('applyProQuestStates', () => {
    const PLAN = [
        { id: 'omega_pro', name: 'Omega Pro', url: 'https://game.granbluefantasy.jp/#quest/supporter/305441/28/0/18' },
        { id: 'showdown_pro', name: 'Showdown Pro', url: 'https://game.granbluefantasy.jp/#quest/supporter/103951/28' },
        { id: 'mystery', name: 'Unlisted', url: 'https://game.granbluefantasy.jp/#quest/supporter/999999/28' },
    ];

    test('drops spent quests and keeps the rest in order', () => {
        const states = classifySkipQuestList([
            { questId: '305441', name: 'Omega Pro', remaining: 2, max: 3, canSkip: true, isOpen: true },
            { questId: '103951', name: 'Showdown Pro', remaining: 0, max: 1, canSkip: true, isOpen: true },
        ]);
        const { runnable, skipped } = applyProQuestStates(PLAN, states);
        // A quest missing from the list stays in: unknown is not a reason to skip.
        expect(runnable.map((q) => q.id)).toEqual(['omega_pro', 'mystery']);
        expect(skipped).toEqual([{ quest: PLAN[1], reason: 'daily limit reached' }]);
    });

    test('an unopened quest is reported as not unlocked', () => {
        const states = classifySkipQuestList([
            { questId: '305441', name: 'Omega Pro', remaining: 3, max: 3, canSkip: true, isOpen: false },
        ]);
        expect(applyProQuestStates(PLAN, states).skipped[0].reason).toBe('not unlocked');
    });
});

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
