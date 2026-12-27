import { jest } from "@jest/globals";
import { moveMouse, humanClick, pointInBox } from "../src/core/human-input.js";

/**
 * Builds a fake Page that records every mouse event with the wall-clock time it
 * arrived, so the tests can assert on the *rate* of events and not just their
 * coordinates. Rate is the whole point of this module.
 */
function makePage() {
  const moves = [];
  const clicks = [];
  return {
    moves,
    clicks,
    mouse: {
      move: jest.fn(async (x, y) => {
        moves.push({ x, y, t: Date.now() });
      }),
      click: jest.fn(async (x, y, opts) => {
        clicks.push({ x, y, opts, t: Date.now() });
      }),
    },
  };
}

describe("human-input pointer realism", () => {
  test("move dispatches events spaced like a real input device, not in one burst", async () => {
    const page = makePage();
    const state = { x: 0, y: 0 };

    await moveMouse(page, state, 400, 300);

    expect(page.moves.length).toBeGreaterThan(5);

    const gaps = page.moves.slice(1).map((m, i) => m.t - page.moves[i].t);
    const zeroGaps = gaps.filter((g) => g === 0).length;

    // The old implementation produced every point in the same millisecond.
    // Allow a minority of coincident timestamps (timer granularity), but the
    // path as a whole must take real time.
    expect(zeroGaps / gaps.length).toBeLessThan(0.5);

    const elapsed = page.moves[page.moves.length - 1].t - page.moves[0].t;
    expect(elapsed).toBeGreaterThan(20);
  });

  test("move ends exactly on the requested target and updates state", async () => {
    const page = makePage();
    const state = { x: 10, y: 10 };

    await moveMouse(page, state, 250, 180);

    const last = page.moves[page.moves.length - 1];
    expect(last.x).toBe(250);
    expect(last.y).toBe(180);
    expect(state).toEqual({ x: 250, y: 180 });
  });

  test("a short hop does not draw a curve", async () => {
    const page = makePage();
    const state = { x: 100, y: 100 };

    await moveMouse(page, state, 102, 101);

    expect(page.moves).toHaveLength(1);
  });

  test("click holds the button for a nonzero dwell", async () => {
    const page = makePage();
    const state = { x: 0, y: 0 };

    await humanClick(page, state, 120, 90);

    expect(page.clicks).toHaveLength(1);
    const { opts } = page.clicks[0];
    // mousedown and mouseup in the same millisecond does not occur in hardware.
    expect(opts.delay).toBeGreaterThan(0);
  });

  test("fast path is cheaper but still paced", async () => {
    const page = makePage();
    const state = { x: 0, y: 0 };

    await humanClick(page, state, 500, 400, { fast: true });

    expect(page.moves.length).toBeGreaterThan(1);
    expect(page.clicks[0].opts.delay).toBeGreaterThan(0);
  });

  test("pointInBox stays inside the box and clusters near centre", async () => {
    const box = { x: 100, y: 200, width: 80, height: 40 };
    const samples = Array.from({ length: 400 }, () => pointInBox(box));

    for (const p of samples) {
      expect(p.x).toBeGreaterThanOrEqual(box.x + box.width * 0.05);
      expect(p.x).toBeLessThanOrEqual(box.x + box.width * 0.95);
      expect(p.y).toBeGreaterThanOrEqual(box.y + box.height * 0.05);
      expect(p.y).toBeLessThanOrEqual(box.y + box.height * 0.95);
    }

    // Gaussian, so the middle third should hold well over a uniform draw's 33%.
    const centerX = box.x + box.width / 2;
    const nearCentre = samples.filter((p) => Math.abs(p.x - centerX) < box.width / 6).length;
    expect(nearCentre / samples.length).toBeGreaterThan(0.45);
  });

  test("clicks do not land on the exact same pixel twice", async () => {
    const box = { x: 0, y: 0, width: 120, height: 60 };
    const seen = new Set(
      Array.from({ length: 50 }, () => {
        const p = pointInBox(box);
        return `${p.x.toFixed(4)},${p.y.toFixed(4)}`;
      })
    );
    expect(seen.size).toBe(50);
  });
});
