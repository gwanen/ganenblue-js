/**
 * Pointer input that looks like a hand moved it.
 *
 * The fingerprint layer (fingerprint.js, stealth-eval.js) settles what the page
 * sees when it inspects the browser. This module settles what it sees when it
 * watches the pointer, which is the part no navigator patch covers.
 *
 * Three things separate the old path from a real cursor:
 *
 * 1. Event spacing. `page.mouse.move` in a bare loop dispatches every point of
 *    the curve in the same millisecond or two. A real pointer is sampled by the
 *    OS at 60-120Hz, so its moves arrive 8-16ms apart. Forty mousemoves inside
 *    2ms is not a shape problem the bezier can fix — it is a rate no hardware
 *    produces.
 *
 * 2. Press duration. `mouse.click()` with no delay puts mousedown and mouseup
 *    in the same millisecond. Human presses run 40-120ms.
 *
 * 3. Terminal accuracy. A bezier always lands on the target first try. Real
 *    pointing overshoots on longer travel and corrects back (Fitts' law), so
 *    perfect arrival on every long move is itself a signature.
 *
 * Everything here works on a bare Puppeteer Page so LoginHandler can share it
 * with PageController without owning a second NetworkListener.
 */

import { sleep, generateBezierCurve, getNormalRandom, getRandomInRange } from "../utils/random.js";
import config from "../utils/config.js";

/** Reads a [min,max] pair from config, falling back to the supplied default. */
function range(key, fallback) {
  const value = config.get(key, null);
  if (Array.isArray(value) && value.length === 2) return value;
  return fallback;
}

/** Uniform sample from a [min,max] pair. */
function pick([min, max]) {
  return getRandomInRange(min, max);
}

/**
 * Per-point delay along a move. Pointer speed is not constant: a hand
 * accelerates out of rest and decelerates into the target, so the samples
 * bunch up in the middle of the path and spread at both ends.
 *
 * @param {number} t - Progress along the path, 0..1.
 * @param {number[]} interval - [min,max] ms between dispatched moves.
 * @returns {number} Delay in ms before the next point.
 */
function moveDelay(t, interval) {
  const [min, max] = interval;
  // Bell over the path: ~0 at the ends, 1 in the middle. Fast middle = small delay.
  const speed = Math.sin(Math.PI * t);
  return min + (max - min) * (1 - speed);
}

/**
 * Moves the pointer to a target along a paced bezier path.
 *
 * @param {import('puppeteer').Page} page
 * @param {{x:number,y:number}} state - Mutable last-position holder; updated in place.
 * @param {number} targetX
 * @param {number} targetY
 * @param {object} [options]
 * @param {boolean} [options.fast=false] - Hot paths that race a network response.
 *   Keeps a reduced point count and a tighter interval, but never zero: an
 *   instantaneous jump is the thing being avoided.
 * @returns {Promise<void>}
 */
export async function moveMouse(page, state, targetX, targetY, options = {}) {
  const { fast = false } = options;

  const start = { x: state.x, y: state.y };
  const end = { x: targetX, y: targetY };
  const distance = Math.hypot(end.x - start.x, end.y - start.y);

  const interval = fast
    ? range("stealth.input.fast_move_interval_ms", [1, 5])
    : range("stealth.input.move_interval_ms", [7, 17]);

  // Already there: one settling move, no curve.
  if (distance < 5) {
    await page.mouse.move(end.x, end.y).catch(() => {});
    state.x = end.x;
    state.y = end.y;
    return;
  }

  const overshootChance = fast ? 0 : config.get("stealth.input.overshoot_chance", 0.25);
  const wantsOvershoot = distance > 150 && Math.random() < overshootChance;

  let approach = end;
  if (wantsOvershoot) {
    // Carry past the target along the direction of travel, then correct back.
    const px = pick(range("stealth.input.overshoot_px", [5, 20]));
    const scale = px / distance;
    approach = {
      x: Math.round(end.x + (end.x - start.x) * scale),
      y: Math.round(end.y + (end.y - start.y) * scale),
    };
  }

  await tracePath(page, state, start, approach, interval, fast);

  if (wantsOvershoot) {
    // The correction is a short, slower move — that is how a real one reads.
    await sleep(getRandomInRange(20, 70));
    await tracePath(page, state, approach, end, interval, false);
  }
}

/**
 * Dispatches one bezier path, pacing each point.
 * @private
 */
async function tracePath(page, state, start, end, interval, fast) {
  const points = generateBezierCurve(start, end);
  // The fast path thins the curve rather than removing the pacing: fewer
  // events, still at a rate an input device could produce.
  const active = fast
    ? points.filter((_, i) => i % 3 === 0 || i === points.length - 1)
    : points;

  for (let i = 0; i < active.length; i++) {
    const point = active[i];
    await page.mouse.move(point.x, point.y).catch(() => {});
    state.x = point.x;
    state.y = point.y;

    if (i < active.length - 1) {
      await sleep(moveDelay(i / active.length, interval));
    }
  }

  // Guarantee the exact endpoint even when the curve rounded away from it.
  if (state.x !== end.x || state.y !== end.y) {
    await page.mouse.move(end.x, end.y).catch(() => {});
    state.x = end.x;
    state.y = end.y;
  }
}

/**
 * Moves to a point and presses, holding the button for a human interval.
 *
 * @param {import('puppeteer').Page} page
 * @param {{x:number,y:number}} state
 * @param {number} x
 * @param {number} y
 * @param {object} [options]
 * @param {boolean} [options.fast=false]
 * @returns {Promise<void>}
 */
export async function humanClick(page, state, x, y, options = {}) {
  const { fast = false } = options;
  await moveMouse(page, state, x, y, { fast });

  const dwell = pick(
    fast
      ? range("stealth.input.fast_click_dwell_ms", [18, 45])
      : range("stealth.input.click_dwell_ms", [45, 115])
  );

  await page.mouse.click(x, y, { delay: Math.round(dwell) });
}

/**
 * Samples a click point inside a bounding box.
 *
 * Gaussian on both axes, clamped inside a 5% margin, so clicks cluster near the
 * centre the way aimed pointing does. Used for every click path — a cached
 * click drawn from a different distribution than a fresh one would split one
 * "user" into two identifiable habits.
 *
 * @param {{x:number,y:number,width:number,height:number}} box
 * @returns {{x:number,y:number}}
 */
export function pointInBox(box) {
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;

  const marginX = box.width * 0.05;
  const marginY = box.height * 0.05;

  const x = Math.max(
    box.x + marginX,
    Math.min(box.x + box.width - marginX, getNormalRandom(centerX, box.width / 6))
  );
  const y = Math.max(
    box.y + marginY,
    Math.min(box.y + box.height - marginY, getNormalRandom(centerY, box.height / 6))
  );

  return { x, y };
}

/**
 * Finds a selector, then clicks it with a real pointer. For callers that hold a
 * bare Page and no PageController (LoginHandler).
 *
 * @param {import('puppeteer').Page} page
 * @param {{x:number,y:number}} state
 * @param {string} selector
 * @param {object} [options]
 * @param {number} [options.timeout=10000]
 * @param {boolean} [options.fast=false]
 * @returns {Promise<boolean>} False when the element or its box was unavailable.
 */
export async function clickSelector(page, state, selector, options = {}) {
  const { timeout = 10000, fast = false } = options;

  const element = await page.waitForSelector(selector, { visible: true, timeout }).catch(() => null);
  if (!element) return false;

  const box = await element.boundingBox().catch(() => null);
  await element.dispose().catch(() => {});
  if (!box) return false;

  const { x, y } = pointInBox(box);
  await humanClick(page, state, x, y, { fast });
  return true;
}

export default { moveMouse, humanClick, pointInBox, clickSelector };
