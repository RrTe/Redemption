import { LOG_LEVELS } from "../config.js";

const LEVEL_PRIORITY = Object.freeze({
  [LOG_LEVELS.DEBUG]: 10,
  [LOG_LEVELS.INFO]: 20,
  [LOG_LEVELS.WARN]: 30,
  [LOG_LEVELS.ERROR]: 40,
  [LOG_LEVELS.SILENT]: 100,
});

/**
 * Creates a minimal leveled console logger for the headless bot process.
 *
 * @param {string} [level=LOG_LEVELS.INFO] Minimum active log level.
 * @returns {{ debug: Function, info: Function, warn: Function, error: Function }} Logger interface.
 */
export function createBotLogger(level = LOG_LEVELS.INFO) {
  const threshold = LEVEL_PRIORITY[level] ?? LEVEL_PRIORITY[LOG_LEVELS.INFO];
  const timestamp = () => new Date().toISOString();

  return {
    debug: (...args) => {
      if (threshold <= LEVEL_PRIORITY[LOG_LEVELS.DEBUG]) {
        console.debug(`[${timestamp()}] [DEBUG]`, ...args);
      }
    },
    info: (...args) => {
      if (threshold <= LEVEL_PRIORITY[LOG_LEVELS.INFO]) {
        console.log(`[${timestamp()}] [INFO]`, ...args);
      }
    },
    warn: (...args) => {
      if (threshold <= LEVEL_PRIORITY[LOG_LEVELS.WARN]) {
        console.warn(`[${timestamp()}] [WARN]`, ...args);
      }
    },
    error: (...args) => {
      if (threshold <= LEVEL_PRIORITY[LOG_LEVELS.ERROR]) {
        console.error(`[${timestamp()}] [ERROR]`, ...args);
      }
    },
  };
}
