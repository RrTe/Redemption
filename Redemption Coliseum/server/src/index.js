require("dotenv").config(); // ✨ FIX: Muss ganz oben stehen, bevor andere Module geladen werden!
const http = require("http");
const express = require("express"); // ✨ NEU: Express für CORS
const cors = require("cors"); // ✨ NEU: CORS Paket
const { Server } = require("colyseus");
const { WebSocketTransport } = require("@colyseus/ws-transport");
const { GameRoom } = require("./rooms/GameRoom");
const { LobbyRoom } = require("./rooms/LobbyRoom"); // ✨ NEU: Hinzufügen
const { botProcessService } = require("./services/BotProcessService");

const { NETWORK_CONFIG } = require("../../shared/networkConfig");
const { ROOM_NAMES } = require("../../shared/protocolConstants");

const logger = require("./utils/logger"); // <-- Logger importieren

const PORT = process.env.PORT || NETWORK_CONFIG.DEFAULT_SERVER_PORT;

// ✨ NEU: Express App erstellen und CORS konfigurieren
const app = express();
app.use(cors()); // Erlaubt Anfragen von überall (für den Start ok)
app.use(express.json());

const httpServer = http.createServer(app);

const gameServer = new Server({
  transport: new WebSocketTransport({
    server: httpServer,
    pingInterval: NETWORK_CONFIG.WS_PING_INTERVAL_MS,
    pingMaxRetries: NETWORK_CONFIG.WS_PING_MAX_RETRIES,
  }),
});
// ✨ FIX: enableRealtimeListing() muss HIER aufgerufen werden, nicht im Raum selbst.
gameServer.define(ROOM_NAMES.GAME, GameRoom).enableRealtimeListing();
gameServer.define(ROOM_NAMES.LOBBY, LobbyRoom); // ✨ NEU: Hinzufügen

gameServer.listen(PORT, () => {
  logger.info(`Colyseus läuft: ws://localhost:${PORT}`);
});

let shuttingDownServer = false;
const handleServerShutdown = async (signal) => {
  if (shuttingDownServer) return;
  shuttingDownServer = true;
  logger.info(`[Server] Received ${signal}. Cleaning up bot processes and shutting down...`);
  try {
    await botProcessService.shutdownAll();
    if (typeof gameServer.gracefullyShutdown === "function") {
      await gameServer.gracefullyShutdown(false);
    }
  } catch (err) {
    logger.error("[Server] Error during graceful shutdown:", err);
  } finally {
    process.exit(0);
  }
};

process.on("SIGINT", () => {
  void handleServerShutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void handleServerShutdown("SIGTERM");
});

