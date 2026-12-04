require("dotenv").config(); // ✨ FIX: Muss ganz oben stehen, bevor andere Module geladen werden!
const http = require("http");
const express = require("express"); // ✨ NEU: Express für CORS
const cors = require("cors"); // ✨ NEU: CORS Paket
const { Server } = require("colyseus");
const { WebSocketTransport } = require("@colyseus/ws-transport");
const { GameRoom } = require("./rooms/GameRoom");
const { LobbyRoom } = require("./rooms/LobbyRoom"); // ✨ NEU: Hinzufügen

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

