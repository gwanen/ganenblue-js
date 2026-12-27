import { isTrackerUrl } from '../src/core/page-controller.js';

describe('isTrackerUrl', () => {
    test('never blocks the game\'s own hosts, whatever the path spells', () => {
        // Each of these contains the substring "ads." and was aborted by the
        // previous full-URL matcher, on the game's own domain.
        const gameUrls = [
            'https://game.granbluefantasy.jp/assets/js/preloads.js',
            'https://game.granbluefantasy.jp/assets/uploads.json',
            'https://game.granbluefantasy.jp/assets/downloads.js',
            'https://gbf.game-a.mbga.jp/assets_en/js/model/threads.js',
            'https://game.granbluefantasy.jp/rest/quest/questskip/skip',
            'https://game.granbluefantasy.jp/analytics/report',
        ];
        for (const url of gameUrls) {
            expect({ url, blocked: isTrackerUrl(url.toLowerCase()) })
                .toEqual({ url, blocked: false });
        }
    });

    test('blocks known third-party tracker hosts', () => {
        const trackers = [
            'https://www.google-analytics.com/collect',
            'https://ssl.google-analytics.com/ga.js',
            'https://stats.g.doubleclick.net/r/collect',
            'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
            'https://www.googletagmanager.com/gtm.js',
            'https://b.scorecardresearch.com/p',
        ];
        for (const url of trackers) {
            expect({ url, blocked: isTrackerUrl(url.toLowerCase()) })
                .toEqual({ url, blocked: true });
        }
    });

    test('blocks generic ad and analytics subdomains on third-party hosts', () => {
        expect(isTrackerUrl('https://ads.example.com/banner.js')).toBe(true);
        expect(isTrackerUrl('https://analytics.example.com/t.js')).toBe(true);
        expect(isTrackerUrl('https://adservice.example.com/x')).toBe(true);
    });

    test('does not block third-party URLs that merely contain the patterns in the path', () => {
        expect(isTrackerUrl('https://cdn.example.com/js/preloads.js')).toBe(false);
        expect(isTrackerUrl('https://cdn.example.com/downloads/file.zip')).toBe(false);
    });

    test('leaves non-http schemes alone instead of throwing', () => {
        expect(isTrackerUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(false);
        expect(isTrackerUrl('blob:https://game.granbluefantasy.jp/abc')).toBe(false);
        expect(isTrackerUrl('not a url at all')).toBe(false);
    });
});
