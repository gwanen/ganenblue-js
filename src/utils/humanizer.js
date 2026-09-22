/**
 * Behavioural pacing.
 *
 * Fingerprint hardening only wins the first request; what gets an account
 * flagged over a long session is cadence. A bot that starts a quest every
 * 47.0s +/- 300ms for nine hours is a perfect machine signature no amount of
 * navigator patching hides. This module injects the things a human session has
 * and a loop does not: skewed (not uniform) delays, short distractions, real
 * breaks, and gradual slow-down as the session wears on.
 */

import { sleep } from './random.js';

/**
 * Samples a log-normal delay. Human inter-action gaps are right-skewed: mostly
 * short, with a long tail. Uniform randomDelay() produces a flat histogram that
 * is itself a tell once enough samples are collected server-side.
 *
 * @param {number} medianMs - The median (not mean) delay.
 * @param {number} [sigma=0.35] - Spread of the underlying normal; larger = longer tail.
 * @param {number} [maxMs] - Optional hard ceiling.
 * @returns {number} Delay in ms.
 */
export function humanDelay(medianMs, sigma = 0.35, maxMs = medianMs * 6) {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
    const value = medianMs * Math.exp(sigma * z);
    return Math.round(Math.min(value, maxMs));
}

/** Random integer in [min, max]. */
function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Samples one gap for a repeated poll (the raid assist list, most of all).
 *
 * A fixed floor is no better than no floor: refreshing at exactly 4000ms every
 * time is still a perfect machine rhythm, just a slower one. This draws each
 * gap separately from a right-skewed distribution inside [min, max] — mostly
 * quick re-checks, sometimes a slower one — and occasionally lingers far longer,
 * the way someone actually reading the list would.
 *
 * @param {object} [options]
 * @param {number} [options.min=2500] - Floor in ms. 0 disables (returns 0).
 * @param {number} [options.max=9000] - Ceiling for ordinary gaps.
 * @param {number} [options.lingerChance=0.08] - Probability of a distracted pause.
 * @param {number[]} [options.lingerMultiplier] - [min,max] multiplier for those.
 * @returns {number} Gap in ms.
 */
export function nextRefreshGap(options = {}) {
    const {
        min = 2500,
        max = 9000,
        lingerChance = 0.08,
        lingerMultiplier = [2, 4],
    } = options;

    if (!min && !max) return 0;

    const low = Math.max(0, Math.min(min, max));
    const high = Math.max(min, max);

    if (high === low) return Math.round(low);

    // Median sits in the lower third of the window, so quick re-checks dominate
    // and the slow tail stays plausible instead of uniform.
    const median = low + (high - low) * 0.35;

    // Resample rather than clamp. Clamping piles every out-of-range draw onto
    // the two boundary values — measured at ~11% of all gaps landing on exactly
    // min or max — which reintroduces the constant this function exists to
    // avoid. Uniform fill is the last resort for a pathologically narrow window.
    let gap = null;
    for (let attempt = 0; attempt < 8; attempt++) {
        const candidate = humanDelay(median, 0.4, high * 4);
        if (candidate >= low && candidate <= high) {
            gap = candidate;
            break;
        }
    }
    if (gap === null) gap = low + Math.random() * (high - low);

    if (Math.random() < lingerChance) {
        const factor = lingerMultiplier[0] + Math.random() * (lingerMultiplier[1] - lingerMultiplier[0]);
        gap = Math.round(gap * factor);
    }

    return Math.round(gap);
}

/**
 * Per-session pacing state. One instance per bot run.
 */
export class SessionPacer {
    /**
     * @param {object} [options]
     * @param {object} [options.logger] - Scoped logger.
     * @param {boolean} [options.enabled=true]
     * @param {number[]} [options.microEvery] - [min,max] runs between short breaks.
     * @param {number[]} [options.microBreakMs] - [min,max] duration of a short break.
     * @param {number[]} [options.longEvery] - [min,max] runs between long breaks.
     * @param {number[]} [options.longBreakMs] - [min,max] duration of a long break.
     * @param {number} [options.fatigueMax=1.35] - Delay multiplier reached late in the session.
     * @param {number} [options.sessionMinutes=0] - Soft cap on session length (0 = none).
     * @param {number} [options.captchaCooldownMs] - Cooldown suggested after a CAPTCHA sighting.
     */
    constructor(options = {}) {
        this.logger = options.logger || console;
        this.enabled = options.enabled !== false;

        this.microEvery = options.microEvery || [4, 9];
        this.microBreakMs = options.microBreakMs || [1500, 7000];
        this.longEvery = options.longEvery || [35, 70];
        this.longBreakMs = options.longBreakMs || [90000, 420000];
        this.fatigueMax = options.fatigueMax || 1.35;
        this.sessionMinutes = options.sessionMinutes || 0;
        this.captchaCooldownMs = options.captchaCooldownMs || 600000;

        this.startedAt = Date.now();
        this.runs = 0;
        this.captchas = 0;
        this.breaksTaken = 0;
        this._nextMicro = randInt(this.microEvery[0], this.microEvery[1]);
        this._nextLong = randInt(this.longEvery[0], this.longEvery[1]);
        this._sessionWarned = false;
        this._stopRequested = false;
    }

    /**
     * Fatigue multiplier: 1.0 at session start, rising toward fatigueMax over
     * the first four hours. Humans get slower; loops do not.
     * @returns {number}
     */
    get fatigue() {
        const hours = (Date.now() - this.startedAt) / 3600000;
        const ramp = Math.min(1, hours / 4);
        return 1 + (this.fatigueMax - 1) * ramp;
    }

    /**
     * Scales a base delay by the current fatigue, with log-normal jitter.
     * @param {number} baseMs
     * @returns {number}
     */
    delayFor(baseMs) {
        if (!this.enabled) return baseMs;
        return humanDelay(baseMs * this.fatigue);
    }

    /**
     * Called once per completed run (quest, raid, or daily skip). Decides
     * whether this is an ordinary gap, a short distraction, or a real break.
     *
     * @param {object} [opts]
     * @param {() => boolean} [opts.isRunning] - Abort check, polled during long breaks.
     * @param {boolean} [opts.counted=true] - False for a loop iteration that did
     *   not actually complete a run (a failed join, a retry, a recovery). Those
     *   still get a small gap, but must not advance the break schedule: a bot
     *   whose retries counted would take breaks several times more often than
     *   the configured per-run cadence says.
     * @returns {Promise<'none'|'micro'|'long'>} The kind of pause taken.
     */
    async betweenRuns(opts = {}) {
        if (!this.enabled) return 'none';

        if (opts.counted === false) {
            await sleep(this.delayFor(250), 25);
            return 'none';
        }

        this.runs++;
        this._checkSessionLength();

        if (this.runs >= this._nextLong) {
            this._nextLong = this.runs + randInt(this.longEvery[0], this.longEvery[1]);
            this._nextMicro = this.runs + randInt(this.microEvery[0], this.microEvery[1]);
            const ms = randInt(this.longBreakMs[0], this.longBreakMs[1]);
            this.breaksTaken++;
            this.logger.info?.(`[Pacing] Break for ${Math.round(ms / 1000)}s after ${this.runs} runs`);
            await this._interruptibleSleep(ms, opts.isRunning);
            return 'long';
        }

        if (this.runs >= this._nextMicro) {
            this._nextMicro = this.runs + randInt(this.microEvery[0], this.microEvery[1]);
            const ms = randInt(this.microBreakMs[0], this.microBreakMs[1]);
            this.logger.debug?.(`[Pacing] Short pause ${ms}ms`);
            await sleep(ms, 15);
            return 'micro';
        }

        await sleep(this.delayFor(400), 25);
        return 'none';
    }

    /**
     * A CAPTCHA means the server already scored this session as suspicious.
     * Resuming at the same tempo is the fastest route to the next one, so the
     * pacer records it and lengthens everything that follows.
     */
    noteCaptcha() {
        this.captchas++;
        this.microEvery = [Math.max(2, this.microEvery[0] - 1), Math.max(3, this.microEvery[1] - 2)];
        this.longEvery = [
            Math.max(10, Math.round(this.longEvery[0] * 0.6)),
            Math.max(15, Math.round(this.longEvery[1] * 0.6)),
        ];
        this.fatigueMax = Math.min(2.5, this.fatigueMax + 0.3);
        this._nextMicro = this.runs + 1;
        this.logger.warn?.(`[Pacing] CAPTCHA #${this.captchas} — tightening cadence for the rest of the session`);
    }

    /** Cooldown to apply before resuming after a human cleared the CAPTCHA. */
    get resumeCooldownMs() {
        return Math.round(this.captchaCooldownMs * Math.min(3, this.captchas || 1));
    }

    /** True once the session has run past the configured soft cap. */
    get shouldStop() {
        return this._stopRequested;
    }

    _checkSessionLength() {
        if (!this.sessionMinutes || this._sessionWarned) return;
        const minutes = (Date.now() - this.startedAt) / 60000;
        if (minutes >= this.sessionMinutes) {
            this._sessionWarned = true;
            this._stopRequested = true;
            this.logger.warn?.(
                `[Pacing] Session has run ${Math.round(minutes)}min (soft cap ${this.sessionMinutes}min) — ` +
                'uninterrupted multi-hour sessions are the strongest behavioural signal'
            );
        }
    }

    async _interruptibleSleep(totalMs, isRunning) {
        const step = 1000;
        let elapsed = 0;
        while (elapsed < totalMs) {
            if (isRunning && !isRunning()) return;
            await sleep(Math.min(step, totalMs - elapsed));
            elapsed += step;
        }
    }

    /** Snapshot for status reporting. */
    stats() {
        return {
            runs: this.runs,
            breaksTaken: this.breaksTaken,
            captchas: this.captchas,
            fatigue: Number(this.fatigue.toFixed(2)),
            sessionMinutes: Math.round((Date.now() - this.startedAt) / 60000),
        };
    }
}

export default SessionPacer;
