/**
 * Guards the selector centralization: every DOM selector lives in
 * config/selectors.yaml, every key referenced from src/ resolves, and no bot
 * module smuggles a selector literal back in.
 */
import { jest } from "@jest/globals";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import yaml from "js-yaml";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selectors = yaml.load(
  fs.readFileSync(path.join(projectRoot, "config/selectors.yaml"), "utf8"),
);

const SRC_FILES = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith(".js")) SRC_FILES.push(full);
  }
})(path.join(projectRoot, "src"));

const read = (file) => fs.readFileSync(file, "utf8");
const resolve = (key) => key.split(".").reduce((o, k) => o?.[k], selectors);

describe("selectors.yaml", () => {
  it("resolves every key referenced by config.selector()", () => {
    const missing = [];
    for (const file of SRC_FILES) {
      for (const m of read(file).matchAll(/config\.selector\(\s*["']([^"']+)["']/g)) {
        if (typeof resolve(m[1]) !== "string") missing.push(`${path.basename(file)}: ${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("resolves every group referenced by config.selectorGroup()", () => {
    const missing = [];
    for (const file of SRC_FILES) {
      for (const m of read(file).matchAll(/config\.selectorGroup\(\s*["']([^"']+)["']/g)) {
        const group = resolve(m[1]);
        if (!group || typeof group !== "object") {
          missing.push(`${path.basename(file)}: ${m[1]}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("resolves every key listed under health.always_present", () => {
    for (const key of selectors.health.always_present) {
      expect(typeof resolve(key)).toBe("string");
    }
  });

  // The whole point of the YAML file: a game UI change should be one edit here,
  // not a hunt through five bot modules. A literal that creeps back into a bot
  // is a selector this file cannot fix.
  it("leaves no CSS selector literal in the bot modules", () => {
    const offenders = [];
    const botDir = path.join(projectRoot, "src", "bot");
    for (const file of SRC_FILES.filter((f) => f.startsWith(botDir))) {
      const lines = read(file).split("\n");
      lines.forEach((line, i) => {
        if (line.trimStart().startsWith("//") || line.trimStart().startsWith("*")) return;
        for (const m of line.matchAll(/["']([.#][A-Za-z0-9_-][^"']*)["']/g)) {
          const value = m[1];
          // URL fragments (#result, #quest/assist) and file extensions are not
          // DOM selectors and belong where they are.
          if (/^#[a-z_]+(\/|$)/.test(value)) continue;
          if (/^\.[a-z]{2,5}\/?$/.test(value)) continue;
          offenders.push(`${path.basename(file)}:${i + 1} ${value}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe("SelectorHealth", () => {
  let health;

  beforeEach(async () => {
    jest.resetModules();
    health = (await import("../src/utils/selector-health.js")).default;
    health.reset();
    health.names.clear();
  });

  it("flags a selector that is looked up repeatedly and never matches", () => {
    health.register("battle.attackButton", ".btn-attack-start");
    for (let i = 0; i < 12; i++) health.record(".btn-attack-start", false);

    const [suspect] = health.suspects(10);
    expect(suspect).toMatchObject({ key: "battle.attackButton", misses: 12 });
  });

  it("does not flag a screen-specific selector that sometimes matches", () => {
    health.register("quest.deckPopup", ".pop-deck.pop-show");
    for (let i = 0; i < 50; i++) health.record(".pop-deck.pop-show", false);
    health.record(".pop-deck.pop-show", true);

    expect(health.suspects(10)).toEqual([]);
  });

  it("stays quiet below the miss threshold", () => {
    health.register("raid.joinButton", ".btn-raid-join");
    for (let i = 0; i < 9; i++) health.record(".btn-raid-join", false);

    expect(health.suspects(10)).toEqual([]);
  });

  it("reports suspects through the logger and returns the count", () => {
    const logger = { warn: jest.fn() };
    health.register("daily.proListButton", ".btn-pro-list");
    for (let i = 0; i < 11; i++) health.record(".btn-pro-list", false);

    expect(health.report(logger)).toBe(1);
    expect(logger.warn.mock.calls.join(" ")).toContain("daily.proListButton");
  });

  it("logs nothing when every selector is healthy", () => {
    const logger = { warn: jest.fn() };
    health.record(".btn-usual-ok", true);

    expect(health.report(logger)).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("config selector accessors", () => {
  let config;

  beforeEach(async () => {
    jest.resetModules();
    config = (await import("../src/utils/config.js")).default;
  });

  it("resolves a key to its selector", () => {
    expect(config.selector("battle.attackButton")).toBe(".btn-attack-start");
  });

  // A typo that resolved to undefined would turn every lookup for it into a
  // silent timeout — the exact failure this centralization exists to surface.
  it("throws on an unknown key instead of returning undefined", () => {
    expect(() => config.selector("battle.noSuchThing")).toThrow(/Unknown selector key/);
  });

  it("throws when a key holds a group rather than a selector", () => {
    expect(() => config.selector("battle")).toThrow(/Unknown selector key/);
  });

  it("returns a whole group for page.evaluate()", () => {
    const group = config.selectorGroup("common");
    expect(group.okButton).toBe(".btn-usual-ok");
  });

  it("throws on an unknown group", () => {
    expect(() => config.selectorGroup("nope")).toThrow(/Unknown selector group/);
  });

  it("registers resolved keys with the health tracker for readable reports", async () => {
    const health = (await import("../src/utils/selector-health.js")).default;
    config.selector("raid.searchRefresh");
    expect(health.names.get(".btn-search-refresh")).toBe("raid.searchRefresh");
  });
});

describe("checkAlwaysPresentSelectors", () => {
  let checkAlwaysPresentSelectors;
  let logger;

  beforeEach(async () => {
    jest.resetModules();
    ({ checkAlwaysPresentSelectors } = await import("../src/bot/bot-common.js"));
    logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn() };
  });

  it("stays quiet when every always-present selector is on the page", async () => {
    const controller = { elementExists: jest.fn(async () => true) };

    const missing = await checkAlwaysPresentSelectors({ controller, logger });

    expect(missing).toEqual([]);
    expect(controller.elementExists).toHaveBeenCalledWith(
      ".btn-treasure-footer-reload",
      3000,
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // The signal this check exists for: a selector the game has renamed is named
  // once at startup instead of silently timing out for the rest of the session.
  it("names the key when a selector is gone", async () => {
    const controller = { elementExists: jest.fn(async () => false) };

    const missing = await checkAlwaysPresentSelectors({ controller, logger });

    expect(missing).toEqual(["navigation.footerReload"]);
    expect(logger.warn.mock.calls.join(" ")).toContain("navigation.footerReload");
  });
});
