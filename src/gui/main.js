import { app, BrowserWindow, ipcMain, Notification, screen, powerSaveBlocker } from "electron";
import path from "path";
import { fileURLToPath } from "url";
import { readFileSync, writeFileSync, existsSync } from "fs";
import yaml from "js-yaml";
import BrowserManager from "../core/browser.js";
import QuestBot from "../bot/quest-bot.js";
import RaidBot from "../bot/raid-bot.js";
import SkipBot from "../bot/skip-bot.js";
import AutoQuestBot from "../bot/auto-quest-bot.js";
import DailyBot from "../bot/daily-bot.js";
import config from "../utils/config.js";
import logger from "../utils/logger.js";
import memoryWatchdog from "../utils/memory-watchdog.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow;

// Store instances per profile: 'p1', 'p2'
// Structure: { [profileId]: { browser: BrowserManager, bot: Bot, stats: Object } }
const instances = new Map();

function getInstance(profileId) {
  if (!instances.has(profileId)) {
    instances.set(profileId, {
      browser: null,
      bot: null,
      stats: {
        startTime: null,
        completedQuests: 0,
        raidsCompleted: 0,
        battleCount: 0,
        lastRate: "0.0/h",
      },
    });
  }
  return instances.get(profileId);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 280,
    height: 720,
    minWidth: 260,
    minHeight: 520,
    // Shown only once the first paint is ready: a blank frame costs nothing
    // to look at but does cost a full layout + paint of the default white page.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // The launcher has no prose to check. Spellcheck loads a dictionary into
      // the renderer and runs over every input the profile forms carry.
      spellcheck: false,
      // Explicit, because this window is a status panel that is minimised for
      // most of a session: let Chromium throttle its timers when it is hidden.
      backgroundThrottling: true,
    },
    // skipTaskbar: true, // Removed to show in taskbar
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());

  // Open DevTools in development
  // mainWindow.webContents.openDevTools();
}

function showNotification(title, body, playSound = false) {
  const notification = new Notification({
    title,
    body,
    silent: !playSound,
  });

  notification.show();

  if (playSound && mainWindow) {
    mainWindow.webContents.send("play-sound", "notification");
  }
}

// A status panel with no video, canvas or 3D has nothing for the GPU process
// to do, and that process is a real resident cost (tens of MB) on top of main
// and renderer. Opt-in rather than default: software rasterisation can look
// different on some drivers, and this must be set before `ready`.
if (config.get("gui.disable_hardware_acceleration") === true) {
  app.disableHardwareAcceleration();
  logger.info("[System] Hardware acceleration disabled for the launcher window");
}

app.whenReady().then(() => {
  createWindow();
  memoryWatchdog.start();

  // Keeps the OS from suspending the app while the screen is locked — suspension
  // is what kills the Chrome renderer and detaches Puppeteer's frame.
  try {
    powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    logger.info("[System] Power save blocker active (survives screen lock)");
  } catch (e) {
    logger.warn(`[System] Power save blocker unavailable: ${e.message}`);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

let powerSaveBlockerId = null;

// --- Stats Updater Loop ---
let statsInterval = null;

function startStatsUpdater() {
  if (statsInterval) return;
  statsInterval = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;

    for (const [profileId, instance] of instances) {
      if (instance.bot && instance.bot.isRunning) {
        const stats = instance.bot.getStats();

        // Calculate duration and rate
        let duration = "00:00:00";
        let rate = "0.0/h";

        if (instance.stats.startTime) {
          const diff = Date.now() - instance.stats.startTime;
          const hours = Math.floor(diff / 3600000)
            .toString()
            .padStart(2, "0");
          const minutes = Math.floor((diff % 3600000) / 60000)
            .toString()
            .padStart(2, "0");
          const seconds = Math.floor((diff % 60000) / 1000)
            .toString()
            .padStart(2, "0");
          duration = `${hours}:${minutes}:${seconds}`;
          rate = instance.stats.lastRate || "0.0/h";
        }

        // Optimization: Skip IPC if stats haven't changed (save CPU/IPC)
        // We compare key metrics. Duration is updated every second, so we only skip
        // if they are EXACTLY the same (unlikely for duration, but good for counts)
        const currentStatus = instance.bot.isPaused ? "Paused" : "Running";
        const last = instance.lastSentStats;

        // If it's the same progress and same status, only updates once per minute (heartbeat)
        const hasChanged =
          !last ||
          last.status !== currentStatus ||
          last.completed !== (stats.completedQuests || stats.raidsCompleted) ||
          last.battleCount !== stats.battleCount ||
          last.redChests !== stats.redChests ||
          last.blueChests !== stats.blueChests ||
          last.goldBricks !== stats.goldBricks ||
          Date.now() - (last.time || 0) > 60000;

        if (hasChanged) {
          mainWindow.webContents.send("bot:status", {
            profileId,
            status: currentStatus,
            stats: { ...stats, duration, rate },
          });
          instance.lastSentStats = {
            status: currentStatus,
            completed: stats.completedQuests || stats.raidsCompleted,
            battleCount: stats.battleCount,
            redChests: stats.redChests,
            blueChests: stats.blueChests,
            goldBricks: stats.goldBricks,
            time: Date.now(),
          };
        }
      }
    }

  }, 1000);
}

function stopStatsUpdater() {
  if (statsInterval) {
    clearInterval(statsInterval);
    statsInterval = null;
  }
}

// Helpers for IPC handlers
const createStatsCallback = (profileId, instance) => (stats) => {
  let duration = "00:00:00";
  let rate = "0.0/h";

  if (instance.stats.startTime) {
    const diff = Date.now() - instance.stats.startTime;
    const hours = Math.floor(diff / 3600000)
      .toString()
      .padStart(2, "0");
    const minutes = Math.floor((diff % 3600000) / 60000)
      .toString()
      .padStart(2, "0");
    const seconds = Math.floor((diff % 60000) / 1000)
      .toString()
      .padStart(2, "0");
    duration = `${hours}:${minutes}:${seconds}`;

    // Calculate and Lock-in Rate (Actual)
    const completed =
      stats.battleCount || stats.completedQuests || stats.raidsCompleted || 0;
    if (diff > 5000) {
      const hoursFloat = diff / 3600000;
      instance.stats.lastRate = (completed / hoursFloat).toFixed(1) + "/h";
    } else {
      instance.stats.lastRate = "0.0/h";
    }
    rate = instance.stats.lastRate;
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("bot:status", {
      profileId,
      status: "Running",
      stats: { ...stats, duration, rate },
    });
  }
};

app.on("before-quit", () => {
  stopStatsUpdater();
  memoryWatchdog.stop();

  if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
    powerSaveBlocker.stop(powerSaveBlockerId);
    powerSaveBlockerId = null;
  }
});

app.on("window-all-closed", async () => {
  if (process.platform !== "darwin") {
    // Close all instances
    for (const [id, instance] of instances) {
      if (instance.bot) {
        try {
          instance.bot.stop();
        } catch (e) {
          console.error(`Failed to stop bot ${id}`, e);
        }
      }
      if (instance.browser) {
        try {
          await instance.browser.close();
        } catch (e) {
          console.error(`Failed to close browser ${id}`, e);
        }
      }
    }
    // Force close JSON window if open

    app.quit();
  }
});

// --- IPC Handlers ---
ipcMain.handle(
  "browser:launch",
  async (event, profileId, browserType = "chromium", deviceSettings = {}) => {
    const instance = getInstance(profileId);

    // Prevent multiple browser instances for the same profile
    if (instance.browser) {
      logger.info(
        `[System] [${profileId}] Browser already active. Reusing instance...`,
      );
      return { success: true, message: "Browser already open" };
    }

    try {
      // Detect display and calculate tiling
      const primaryDisplay = screen.getPrimaryDisplay();
      const { width: screenW, height: screenH } = primaryDisplay.workAreaSize;
      const halfW = Math.floor(screenW / 2);

      // Build browser config — if no custom width is provided, auto-tile profile 1/2
      const browserConfig = {
        ...config.get("browser"),
        browser_type: browserType,
        disable_sandbox: !!deviceSettings.disable_sandbox,
        // `!!deviceSettings.save_profile` turned an absent setting into an
        // explicit false, which overrode the config default. Only coerce when
        // the GUI actually has a value for it.
        save_profile:
          deviceSettings.save_profile === undefined
            ? config.get("browser.save_profile", true)
            : !!deviceSettings.save_profile,
        emulation: {
          ...deviceSettings,
          mode: "custom", // Force custom mode for browser manager
          width: deviceSettings.width || halfW,
          height: deviceSettings.height || screenH,
          x: deviceSettings.x ?? (profileId === "p1" ? 0 : halfW),
          y: deviceSettings.y ?? 0,
        },
      };

      // Create new browser manager for this profile
      instance.browser = new BrowserManager(browserConfig, profileId);
      await instance.browser.launch();

      // Navigate to GBF and perform auto-login
      await instance.browser.navigateAndLogin(
        "http://game.granbluefantasy.jp/",
      );

      return { success: true };
    } catch (error) {
      logger.error(`[Error] [${profileId}] Failed to launch browser:`, error);
      return { success: false, message: error.message };
    }
  },
);

ipcMain.handle("browser:close", async (event, profileId) => {
  const instance = getInstance(profileId);
  if (instance.browser) {
    try {
      logger.info(`[System] [${profileId}] Closing browser...`);
      await instance.browser.close();
      instance.browser = null;
      instance.bot = null; // Also clear bot instance if browser closes
      return { success: true };
    } catch (error) {
      logger.error(`[Error] [${profileId}] Failed to close browser:`, error);
      return { success: false, message: error.message };
    }
  }
  return { success: true }; // Already closed
});

ipcMain.handle("bot:start", async (event, profileId, settings) => {
  const instance = getInstance(profileId);

  if (instance.bot && instance.bot.isRunning) {
    return { success: false, message: "Bot is already running" };
  }

  if (!instance.browser || !instance.browser.page) {
    return {
      success: false,
      message: 'Browser not initialized. Click "Open Browser" first.',
    };
  }

  try {
    logger.info(
      `[System] [${profileId}] Starting automation in ${settings.botMode} mode...`,
    );
    logger.debug(`[Bot] [${profileId}] Settings: ${JSON.stringify(settings)}`);

    instance.settings = settings; // Store for watchdog check

    const botMode = settings.botMode || "quest";

    const isFreeQuest = botMode === "free_quest";
    if (botMode === "quest" || isFreeQuest) {
      instance.bot = new QuestBot(instance.browser.page, {
        questUrl: settings.questUrl || config.get("bot.quest_url"),
        maxQuests: parseInt(settings.maxRuns) || config.get("bot.max_quests"),
        battleMode: settings.battleMode || config.get("bot.battle_mode"),
        onBattleEnd: createStatsCallback(profileId, instance),
        blockResources: settings.blockResources,
        fastRefresh: isFreeQuest ? false : settings.fastRefresh,
        noRefresh: isFreeQuest,
        summonRefresh: isFreeQuest ? false : settings.summonRefresh,
        skillRefresh: isFreeQuest ? false : settings.skillRefresh,
        preBattleAutoAttack: settings.preBattleAutoAttack ? "one-touch" : "off",
        turboMode: settings.turboMode,
        onRecover: () => instance.browser.recoverPage(),
        profileId: profileId,
      });
    } else if (botMode === "replicard") {
      // Replicard Mode (QuestBot variant)
      instance.bot = new QuestBot(instance.browser.page, {
        questUrl: settings.questUrl || config.get("bot.quest_url"),
        maxQuests: parseInt(settings.maxRuns) || config.get("bot.max_quests"),
        battleMode: settings.battleMode || config.get("bot.battle_mode"),
        onBattleEnd: createStatsCallback(profileId, instance),
        blockResources: settings.blockResources,
        fastRefresh: settings.fastRefresh,
        summonRefresh: settings.summonRefresh,
        skillRefresh: settings.skillRefresh,
        preBattleAutoAttack: settings.preBattleAutoAttack ? "one-touch" : "off",
        turboMode: settings.turboMode,
        isReplicard: true,
        onRecover: () => instance.browser.recoverPage(),
        profileId: profileId,
      });
    } else if (botMode === "xeno_replicard") {
      // Xeno Replicard Mode
      instance.bot = new QuestBot(instance.browser.page, {
        questUrl: settings.questUrl || config.get("bot.quest_url"),
        maxQuests: parseInt(settings.maxRuns) || config.get("bot.max_quests"),
        battleMode: settings.battleMode || config.get("bot.battle_mode"),
        onBattleEnd: createStatsCallback(profileId, instance),
        blockResources: settings.blockResources,
        fastRefresh: settings.fastRefresh,
        summonRefresh: settings.summonRefresh,
        skillRefresh: settings.skillRefresh,
        preBattleAutoAttack: settings.preBattleAutoAttack ? "one-touch" : "off",
        turboMode: settings.turboMode,
        isReplicard: true,
        isXeno: true,
        zoneId: settings.zoneId,
        onRecover: () => instance.browser.recoverPage(),
        profileId: profileId,
      });
    } else if (botMode === "raid") {
      // Raid Mode
      instance.bot = new RaidBot(instance.browser.page, {
        initialUrl: settings.questUrl || config.get("bot.quest_url"),
        maxRaids: parseInt(settings.maxRuns) || config.get("bot.max_quests"),
        battleMode: settings.battleMode || "full_auto",
        honorTarget: parseInt(settings.honorTarget) || 0,
        targetUser: settings.raidTargetUser || null,
        onBattleEnd: createStatsCallback(profileId, instance),
        blockResources: settings.blockResources,
        fastRefresh: settings.fastRefresh,
        summonRefresh: settings.summonRefresh,
        skillRefresh: settings.skillRefresh,
        preBattleAutoAttack: settings.preBattleAutoAttack ? "one-touch" : "off",
        refreshOnStart: settings.refreshOnStart,
        turboMode: settings.turboMode,
        onRecover: () => instance.browser.recoverPage(),
        profileId: profileId,
      });
    } else if (botMode === "auto_quest") {
      instance.bot = new AutoQuestBot(instance.browser.page, {
        onBattleEnd: createStatsCallback(profileId, instance),
        blockResources: settings.blockResources,
        turboMode: settings.turboMode,
        onRecover: () => instance.browser.recoverPage(),
        profileId: profileId,
      });
    } else if (botMode === "daily") {
      instance.bot = new DailyBot(instance.browser.page, {
        quests: Array.isArray(settings.dailyQuests) ? settings.dailyQuests : null,
        repeatUntilFail: settings.dailyRepeat,
        onBattleEnd: createStatsCallback(profileId, instance),
        blockResources: settings.blockResources,
        turboMode: settings.turboMode,
        onRecover: () => instance.browser.recoverPage(),
        profileId: profileId,
      });
    } else if (botMode === "skip") {
      instance.bot = new SkipBot(instance.browser.page, {
        questUrl: settings.questUrl || config.get("bot.quest_url"),
        maxRuns: parseInt(settings.maxRuns) || config.get("bot.max_quests"),
        blockResources: settings.blockResources,
        onBattleEnd: createStatsCallback(profileId, instance),
        turboMode: settings.turboMode,
        onRecover: () => instance.browser.recoverPage(),
        profileId: profileId,
      });
    } else {
      return { success: false, message: `Unknown bot mode: ${botMode}` };
    }

    // Start bot loop (non-blocking)
    const currentBot = instance.bot;
    instance.stats.startTime = Date.now(); // Track start time
    startStatsUpdater(); // Ensure updater is running

    currentBot
      .start()
      .then(() => {
        const stats = currentBot.getStats();
        const quests = stats.completedQuests || 0;
        const raids = stats.raidsCompleted || 0;

        logger.info(
          `[System] [${profileId}] Done — Quests: ${quests} | Raids: ${raids}`,
        );
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("bot:status", {
            profileId,
            status: "Stopped",
          });
        }

        // Show completion notification
        showNotification(
          "Farming Complete! 🥳",
          `[${profileId}] Finished: ${quests} Quests | ${raids} Raids`,
          true,
        );
      })
      .catch((err) => {
        logger.error(`[Error] [Bot] [${profileId}] Execution error:`, err);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("bot:status", {
            profileId,
            status: "Error",
          });
        }

        // Show error notification
        showNotification(
          "Bot Stopped",
          `[${profileId}] Stopped: ${err.message || "Execution error"}`,
          true,
        );
      });

    return { success: true };
  } catch (error) {
    logger.error(`[Error] [Bot] [${profileId}] Initiation failure:`, error);
    return { success: false, message: error.message };
  }
});

ipcMain.handle("bot:stop", async (event, profileId) => {
  const instance = getInstance(profileId);
  if (instance.bot) {
    instance.bot.stop();
    // Fix #8: Ensure the NetworkListener is properly stopped to prevent response handler leak
    if (instance.bot.battle && instance.bot.battle.controller) {
      instance.bot.battle.controller
        .stop()
        .catch((e) => logger.debug("[Cleanup] Controller stop error:", e));
    }
    instance.bot = null;
  }
  logger.info(`[System] [${profileId}] Bot stopped`);
  return { success: true };
});

ipcMain.handle("bot:resume", async (event, profileId) => {
  const instance = getInstance(profileId);
  if (instance.bot && instance.bot.isPaused) {
    instance.bot.resume();
    logger.info(`[System] [${profileId}] Bot resumed`);
    return { success: true };
  }
  return { success: false, message: "Bot is not paused" };
});

ipcMain.handle("bot:get-status", (event, profileId) => {
  const instance = getInstance(profileId);
  if (!instance.bot) return { status: "Stopped" };
  const stats = instance.bot.getStats();
  return {
    status: stats.isRunning
      ? stats.isPaused
        ? "Paused"
        : "Running"
      : "Stopped",
    stats,
  };
});

ipcMain.handle("bot:reset-stats", (event, profileId) => {
  const instance = getInstance(profileId);
  if (instance.bot) {
    if (instance.bot.battleTimes) instance.bot.battleTimes = [];
    if (instance.bot.battleTurns) instance.bot.battleTurns = [];
    instance.bot.questsCompleted = 0;
    instance.bot.raidsCompleted = 0;
    if (typeof instance.bot.battleCount !== "undefined")
      instance.bot.battleCount = 0;
    if (typeof instance.bot.totalTurns !== "undefined")
      instance.bot.totalTurns = 0;
    if (typeof instance.bot.redChests !== "undefined") instance.bot.redChests = 0;
    if (typeof instance.bot.blueChests !== "undefined") instance.bot.blueChests = 0;
    if (typeof instance.bot.goldBricks !== "undefined") instance.bot.goldBricks = 0;
    if (typeof instance.bot.skipsCompleted !== "undefined")
      instance.bot.skipsCompleted = 0; // Daily mode counter
    instance.stats.startTime = null; // Reset timer
    instance.stats.lastRate = "0.0/h"; // Reset rate

    logger.info(`[System] [${profileId}] Statistics reset`);
    return { success: true };
  }
  return { success: false, message: "No bot instance running" };
});

ipcMain.handle("daily:list", () => {
  const quests = config.get("daily.quests", []) || [];
  return {
    success: true,
    quests: quests
      .filter((q) => q && q.id && q.url)
      .map((q) => ({ id: q.id, name: q.name || q.id, enabled: q.enabled !== false })),
  };
});

// Null width/height keeps the current dimension. Never shrinks past the
// window minimums, so a toggle can't strand the UI at an unusable size.
ipcMain.handle("app:resize-window", async (event, width, height) => {
  if (!mainWindow) return { success: false };
  const [curW, curH] = mainWindow.getSize();
  const [minW, minH] = mainWindow.getMinimumSize();
  mainWindow.setSize(
    Math.max(minW, width || curW),
    Math.max(minH, height || curH),
  );
  return { success: true };
});

ipcMain.handle("credentials:save", async (event, profileId, credentials) => {
  try {
    const credPath = path.join(__dirname, "../../config/credentials.yaml");
    let data = {};

    if (existsSync(credPath)) {
      try {
        data = yaml.load(readFileSync(credPath, "utf8")) || {};
      } catch (e) {
        /* ignore */
      }
    }

    if (!data.profiles) data.profiles = {};

    data.profiles[profileId] = {
      email: credentials.email || "",
      password: credentials.password || "",
      discord_webhook: credentials.discordWebhook || "",
    };

    writeFileSync(credPath, yaml.dump(data), "utf8");
    logger.info(`[System] [${profileId}] Credentials updated`);
    return { success: true };
  } catch (error) {
    logger.error(
      `[Error] [Gui] [${profileId}] Credential update failure:`,
      error.message,
    );
    return { success: false, message: error.message };
  }
});

ipcMain.handle("credentials:load", async (event, profileId) => {
  try {
    const credPath = path.join(__dirname, "../../config/credentials.yaml");

    if (!existsSync(credPath)) {
      return { success: true, credentials: null };
    }

    const fileContents = readFileSync(credPath, "utf8");
    const data = yaml.load(fileContents);

    if (data && data.profiles) {
      // Direct match
      if (data.profiles[profileId]) {
        return { success: true, credentials: data.profiles[profileId] };
      }
      // Legacy mapping: p1 -> profile1, p2 -> profile2
      const legacyMap = { p1: "profile1", p2: "profile2" };
      const legacyKey = legacyMap[profileId];
      if (legacyKey && data.profiles[legacyKey]) {
        return { success: true, credentials: data.profiles[legacyKey] };
      }
    }

    return { success: true, credentials: null };
  } catch (error) {
    logger.error(
      `[Error] [Gui] Failed to load credentials for ${profileId}:`,
      error.message,
    );
    return { success: false, message: error.message };
  }
});

ipcMain.handle("app:restart", async () => {
  logger.info("[System] Restarting application...");
  app.relaunch();
  app.exit(0);
});

// Setup log streaming to renderer
// We need to extend our logger to send events to mainWindow
import winston from "winston";

class GuiTransport extends winston.Transport {
  log(info, callback) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("log:update", {
        level: info.level,
        message: info.message,
        profileId: info.profileId || null, // stamped by createScopedLogger's child logger
      });

      // High-priority notification for Captcha/Safety issues
      if (
        info.level === "error" &&
        (info.message.includes("Captcha") || info.message.includes("[Safety]"))
      ) {
        const isLogout =
          info.message.includes("Logged out") ||
          info.message.includes("Session");
        const pid = info.profileId || "sys";
        showNotification(
          isLogout ? "🚨 SESSION EXPIRED 🚨" : "⚠️ ACTION REQUIRED ⚠️",
          isLogout
            ? `[${pid}] Session expired. Please log in again.`
            : `[${pid}] Captcha Detected - Manual intervention required.`,
          true,
        );
      }
    }
    callback();
  }
}

logger.add(new GuiTransport());
