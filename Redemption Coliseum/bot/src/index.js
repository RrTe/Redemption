import { BotRunner } from "./BotRunner.js";
import { formatHelpText, parseCliConfig } from "./config.js";
import { createBotLogger } from "./utils/logger.js";

/**
 * CLI entrypoint for launching the headless Redemption Coliseum bot.
 */
async function main() {
  let config;
  try {
    config = parseCliConfig(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[Bot CLI Error] ${err.message}`);
    console.error("");
    console.error(formatHelpText());
    process.exit(1);
  }

  if (config.help) {
    console.log(formatHelpText());
    process.exit(0);
  }

  const logger = createBotLogger(config.logLevel);
  let runner = null;
  let shuttingDown = false;

  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[Bot CLI] Shutting down (${signal})...`);
    try {
      await runner?.stop();
    } catch (err) {
      logger.error("[Bot CLI] Error during shutdown:", err);
    }
    process.exit(exitCode);
  };

  runner = new BotRunner(config, {
    logger,
    onGameOver: () => {
      if (config.exitOnGameOver) {
        void shutdown("game_over", 0);
      }
    },
    onDisconnected: (code) => {
      if (!shuttingDown) {
        logger.info(`[Bot CLI] Connection closed (code=${code}). Exiting.`);
        process.exit(0);
      }
    },
  });

  process.on("SIGINT", () => {
    void shutdown("SIGINT", 0);
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM", 0);
  });

  try {
    await runner.start();
  } catch (err) {
    logger.error("[Bot CLI] Failed to start bot:", err?.message || err);
    await shutdown("startup_error", 1);
  }
}

void main();
