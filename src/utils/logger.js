import winston from 'winston';
import fs from 'fs';
import path from 'path';
import config from './config.js';

// The `logging:` block in config/default.yaml used to be dead: this module
// hardcoded level 'info' and both transports, so neither `level` nor `console`
// had any effect. They are read here now. config.js imports nothing from this
// module, so reading config at logger construction is not circular.
const level = config.get('logging.level', 'info');
const file = config.get('logging.file', 'logs/bot.log');
const useConsole = config.get('logging.console', true) !== false;

const logsDir = path.dirname(file) || 'logs';
if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
}

const transports = [];

if (useConsole) {
    transports.push(new winston.transports.Console({
        format: winston.format.combine(
            winston.format.colorize(),
            winston.format.simple()
        )
    }));
}

transports.push(new winston.transports.File({
    filename: file,
    maxsize: 10 * 1024 * 1024, // 10 MB per file
    maxFiles: 3,               // Keep last 3 rotated files
    tailable: true             // Always write to bot.log, rotate older ones
}));

const logger = winston.createLogger({
    level,
    format: winston.format.combine(
        winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
        winston.format.printf(({ timestamp, level, message }) => {
            return `[${timestamp}] ${level.toUpperCase()}: ${message}`;
        })
    ),
    transports
});

/**
 * Helper to create profile-scoped logger.
 * Uses Winston's child() so every log entry automatically carries { profileId } as metadata.
 * @param {string} profileId - The unique identifier for the browser profile.
 * @returns {import('winston').Logger} A scoped logger instance.
 */
export const createScopedLogger = (profileId) => {
    return logger.child({ profileId });
};

export default logger;
