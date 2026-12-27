import { jest } from '@jest/globals';
import PageController from '../src/core/page-controller.js';
import config from '../src/utils/config.js';

/**
 * _resolveBlockedAssetTypes only reads this.logger and the config singleton,
 * so it is called against a stub instead of a real PageController: the
 * constructor starts a NetworkListener and a CDP session on the page.
 */
function resolve() {
    const warnings = [];
    const stub = { logger: { warn: (m) => warnings.push(m) } };
    const result = PageController.prototype._resolveBlockedAssetTypes.call(stub);
    return { result, warnings };
}

describe('stealth.blocked_asset_types', () => {
    beforeEach(() => {
        config.set('stealth.blocked_asset_types', undefined);
        config.set('stealth.block_game_assets', false);
    });

    test('defaults to blocking no game assets, so trackers only', () => {
        expect(resolve().result).toEqual([]);
    });

    test('honors an explicit list', () => {
        config.set('stealth.blocked_asset_types', ['media', 'font']);
        expect(resolve().result).toEqual(['media', 'font']);
    });

    test('an explicit empty list is not overridden by the legacy flag', () => {
        config.set('stealth.blocked_asset_types', []);
        config.set('stealth.block_game_assets', true);
        expect(resolve().result).toEqual([]);
    });

    test('legacy block_game_assets still means all three when the list is absent', () => {
        config.set('stealth.block_game_assets', true);
        expect(resolve().result).toEqual(['image', 'media', 'font']);
    });

    test('normalizes case and surrounding whitespace', () => {
        config.set('stealth.blocked_asset_types', [' Image ', 'FONT']);
        expect(resolve().result).toEqual(['image', 'font']);
    });

    test('drops unknown entries and warns, keeping the valid ones', () => {
        config.set('stealth.blocked_asset_types', ['image', 'script', 'xhr']);
        const { result, warnings } = resolve();
        expect(result).toEqual(['image']);
        expect(warnings.join(' ')).toMatch(/script, xhr/);
    });

    test('a non-list value blocks trackers only rather than throwing', () => {
        config.set('stealth.blocked_asset_types', 'image');
        const { result, warnings } = resolve();
        expect(result).toEqual([]);
        expect(warnings.join(' ')).toMatch(/not a list/);
    });
});
