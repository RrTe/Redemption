// server/src/services/FirstPlayerService.js
const logger = require("../utils/logger");
const { cardDatabase } = require("../data/cardDatabase");
const {
  FIRST_PLAYER_METHODS,
  FIRST_PLAYER_CHOICES,
  COIN_FACES,
  RPS_THROWS,
  RARITY_DRAW_TIERS,
  normalizeFirstPlayerMethod,
  classifyRarityDrawTier,
} = require("../../../shared/firstPlayerConstants");

const DISTINCT_DICE_PAIRS = (() => {
  const pairs = [];
  for (let high = 2; high <= 6; high++) {
    for (let low = 1; low < high; low++) {
      pairs.push([high, low]);
    }
  }
  return pairs;
})();

const RPS_THROW_LIST = Object.freeze([
  RPS_THROWS.ROCK,
  RPS_THROWS.PAPER,
  RPS_THROWS.SCISSORS,
]);

const VALID_COIN_FACES = new Set([COIN_FACES.HEADS, COIN_FACES.TAILS]);
const VALID_RPS_THROWS = new Set(RPS_THROW_LIST);

let cachedDefaultRarityPools = null;

/**
 * Groups eligible cards into the 4 strict whitelisted Rarity Draw tiers.
 *
 * @param {Array<object>} cards Card database array.
 * @returns {Record<"common" | "uncommon" | "rare" | "ultra_rare", Array<object>>}
 */
function buildRarityPools(cards) {
  if (cards === cardDatabase && cachedDefaultRarityPools) {
    return cachedDefaultRarityPools;
  }
  const pools = {
    common: [],
    uncommon: [],
    rare: [],
    ultra_rare: [],
  };
  for (const card of cards || []) {
    const tier = classifyRarityDrawTier(card);
    if (tier && pools[tier.key]) {
      pools[tier.key].push(card);
    }
  }
  if (cards === cardDatabase) {
    cachedDefaultRarityPools = pools;
  }
  return pools;
}

function pickRandom(list, rng) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const idx = Math.min(list.length - 1, Math.floor(rng() * list.length));
  return list[idx];
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function doesRpsBeat(a, b) {
  return (
    (a === RPS_THROWS.ROCK && b === RPS_THROWS.SCISSORS) ||
    (a === RPS_THROWS.PAPER && b === RPS_THROWS.ROCK) ||
    (a === RPS_THROWS.SCISSORS && b === RPS_THROWS.PAPER)
  );
}

/**
 * Builds a shuffled 4-card mini-pile (1 Common, 1 Uncommon, 1 Rare, 1 Ultra Rare)
 * from the strict 4-rarity whitelist, or returns null if any tier is empty.
 */
function buildShuffledFourCardPile(cards, rng) {
  const pools = buildRarityPools(cards);
  const tierKeys = [
    RARITY_DRAW_TIERS.COMMON,
    RARITY_DRAW_TIERS.UNCOMMON,
    RARITY_DRAW_TIERS.RARE,
    RARITY_DRAW_TIERS.ULTRA_RARE,
  ];
  if (!tierKeys.every((t) => pools[t.key] && pools[t.key].length > 0)) {
    return null;
  }
  const miniPile = tierKeys.map((tier) => {
    const picked = pickRandom(pools[tier.key], rng);
    return {
      id: String(picked.id || ""),
      name: String(picked.Name || "Unknown Card"),
      imageFile: String(picked.ImageFile || ""),
      rarityKey: tier.key,
      rarityRank: tier.rank,
    };
  });
  return shuffleInPlace(miniPile, rng);
}

function publishRollPayload(room, payload) {
  room.state.firstPlayerRollWinnerId =
    payload.stage === "resolved" ? payload.winnerId || "" : "";
  room.state.firstPlayerRollJson = JSON.stringify(payload);
}

/**
 * Service handling interactive pre-Turn-1 starting-player determination and turn-order choice.
 */
class FirstPlayerService {
  /**
   * Builds the 4-tier whitelisted rarity pools from a card collection.
   *
   * @param {Array<object>} [cards=cardDatabase] Source card collection.
   * @returns {Record<"common" | "uncommon" | "rare" | "ultra_rare", Array<object>>}
   */
  static getRarityPools(cards = cardDatabase) {
    return buildRarityPools(cards);
  }

  /**
   * Generates a complete resolved roll payload directly (used for Dice Roll and direct unit tests).
   */
  static generateRollPayload({
    playerIds,
    method,
    isBotMatch = false,
    botSessionId = null,
    rng = Math.random,
    cards = cardDatabase,
  }) {
    const resolvedMethod = normalizeFirstPlayerMethod(method);
    const p0 = playerIds[0] || "";
    const p1 = playerIds[1] || p0;
    const winnerIndex = rng() < 0.5 ? 0 : 1;
    const winnerId = winnerIndex === 0 ? p0 : p1;
    const loserId = winnerIndex === 0 ? p1 : p0;

    const payload = {
      method: resolvedMethod,
      stage: "resolved",
      sequenceId: 1,
      winnerId,
      loserId,
    };

    if (isBotMatch && botSessionId && winnerId === botSessionId) {
      payload.botAutoChoice = FIRST_PLAYER_CHOICES.FIRST;
    }

    if (resolvedMethod === FIRST_PLAYER_METHODS.COIN) {
      const assignedFaces = {
        [p0]: COIN_FACES.HEADS,
        [p1]: COIN_FACES.TAILS,
      };
      payload.coin = {
        resultFace: assignedFaces[winnerId] || COIN_FACES.HEADS,
        assignedFaces,
      };
      return payload;
    }

    if (resolvedMethod === FIRST_PLAYER_METHODS.RPS) {
      const winThrow = pickRandom(RPS_THROW_LIST, rng);
      const loseThrow =
        winThrow === RPS_THROWS.ROCK
          ? RPS_THROWS.SCISSORS
          : winThrow === RPS_THROWS.PAPER
            ? RPS_THROWS.ROCK
            : RPS_THROWS.PAPER;
      payload.rps = {
        [winnerId]: winThrow,
        [loserId]: loseThrow,
      };
      return payload;
    }

    if (resolvedMethod === FIRST_PLAYER_METHODS.RARITY_DRAW) {
      const miniPile = buildShuffledFourCardPile(cards, rng);
      if (miniPile) {
        const sortedTwo = [miniPile[0], miniPile[1]].sort(
          (a, b) => b.rarityRank - a.rarityRank,
        );
        payload.rarityDraw = {
          totalSlots: 4,
          activePickerId: "",
          pickedSlotsByPlayer: { [winnerId]: 0, [loserId]: 1 },
          drawnByPlayer: {
            [winnerId]: sortedTwo[0],
            [loserId]: sortedTwo[1],
          },
        };
        return payload;
      }
      payload.method = FIRST_PLAYER_METHODS.DICE;
    }

    const [highDie, lowDie] = pickRandom(DISTINCT_DICE_PAIRS, rng);
    payload.dice = {
      [winnerId]: highDie,
      [loserId]: lowDie,
    };
    return payload;
  }

  /**
   * Draws 8-card starting hands for both players and begins the interactive determination flow:
   * - `auto`: selects starting player randomly and starts Turn 1 immediately (no overlay).
   * - `dice`: rolls 3D dice immediately into `stage: "resolved"`.
   * - `rarity_draw`: deals 4 face-down cards (`stage: "picking"`).
   * - `coin`: prompts Heads / Tails selection (`stage: "picking"`).
   * - `rps`: prompts secret Rock / Paper / Scissors selection (`stage: "picking"`).
   */
  static beginDetermination(room, { drawHandsFn, finalizeFn, rng = Math.random, cards = cardDatabase }) {
    const divertedIds = typeof drawHandsFn === "function" ? drawHandsFn(room) : [];
    const divertedList = Array.isArray(divertedIds) ? divertedIds : [];

    const playerIds = room.clients?.length >= 2
      ? room.clients.map((c) => c.sessionId)
      : Array.from(room.state.players.keys());
    const method = normalizeFirstPlayerMethod(room.firstPlayerMethod);

    if (method === FIRST_PLAYER_METHODS.AUTO) {
      room._initialDivertedLostSoulIds = null;
      room._firstPlayerSecret = null;
      room.state.awaitingFirstPlayerChoice = false;
      room.state.firstPlayerRollWinnerId = "";
      room.state.firstPlayerRollJson = "";
      const startingClientId = playerIds[rng() < 0.5 ? 0 : 1] || playerIds[0] || "";
      if (typeof finalizeFn === "function") {
        finalizeFn(room, startingClientId, divertedList);
      }
      logger.info(`[FirstPlayerService] Room ${room.roomId}: automatic starting player '${startingClientId}'.`);
      return;
    }

    room._initialDivertedLostSoulIds = divertedList;

    room.state.activePlayer = "";
    room.state.startingPlayerId = "";
    room.state.currentPhase = "";
    room.state.awaitingFirstPlayerChoice = true;
    room._firstPlayerSecret = null;

    if (method === FIRST_PLAYER_METHODS.RARITY_DRAW) {
      const secretSlots = buildShuffledFourCardPile(cards, rng);
      if (secretSlots) {
        const firstPickerId =
          room.isBotMatch && room.humanSessionId
            ? room.humanSessionId
            : rng() < 0.5
              ? playerIds[0]
              : playerIds[1];
        room._firstPlayerSecret = {
          method,
          playerIds,
          secretSlots,
          pickedSlotsByPlayer: {},
          activePickerId: firstPickerId,
          sequenceId: 1,
        };
        publishRollPayload(room, {
          method,
          stage: "picking",
          sequenceId: 1,
          winnerId: "",
          loserId: "",
          rarityDraw: {
            totalSlots: 4,
            activePickerId: firstPickerId,
            pickedSlotsByPlayer: {},
          },
        });
        logger.info(`[FirstPlayerService] Room ${room.roomId}: started interactive rarity_draw (firstPicker='${firstPickerId}').`);
        return;
      }
    }

    if (method === FIRST_PLAYER_METHODS.COIN) {
      room._firstPlayerSecret = {
        method,
        playerIds,
        sequenceId: 1,
      };
      publishRollPayload(room, {
        method,
        stage: "picking",
        sequenceId: 1,
        winnerId: "",
        loserId: "",
        coin: {
          assignedFaces: {},
        },
      });
      logger.info(`[FirstPlayerService] Room ${room.roomId}: started interactive coin pick.`);
      return;
    }

    if (method === FIRST_PLAYER_METHODS.RPS) {
      room._firstPlayerSecret = {
        method,
        playerIds,
        rpsChoices: {},
        tieCount: 0,
        lastTieThrow: "",
        sequenceId: 1,
      };
      publishRollPayload(room, {
        method,
        stage: "picking",
        sequenceId: 1,
        winnerId: "",
        loserId: "",
        rpsPicking: {
          lockedPlayerIds: [],
          tieCount: 0,
        },
      });
      logger.info(`[FirstPlayerService] Room ${room.roomId}: started interactive RPS pick.`);
      return;
    }

    // Default: Dice Roll resolves immediately
    const rollPayload = this.generateRollPayload({
      playerIds,
      method: FIRST_PLAYER_METHODS.DICE,
      isBotMatch: Boolean(room.isBotMatch),
      botSessionId: room.botSessionId || null,
      rng,
      cards,
    });
    publishRollPayload(room, rollPayload);
    const winner = room.state.players.get(rollPayload.winnerId);
    if (winner && typeof room.broadcastGameLog === "function") {
      room.broadcastGameLog(
        `${winner.name} won the starting player dice roll and chooses turn order.`,
      );
    }
  }

  /**
   * Unified entry point for `chooseFirstPlayer` messages across both `"picking"`
   * (card slot / coin face / RPS symbol) and `"resolved"` (`"first"` / `"second"` turn order).
   */
  static handleClientAction(room, actingSessionId, message, { finalizeFn, rng = Math.random }) {
    const state = room?.state;
    if (!state || !state.awaitingFirstPlayerChoice || state.winnerId) {
      return false;
    }

    if (room._firstPlayerSecret) {
      return this._handleInteractivePick(room, actingSessionId, message || {}, rng);
    }

    return this.resolveChoice(room, actingSessionId, message?.choice, { finalizeFn });
  }

  /** @private */
  static _handleInteractivePick(room, actingSessionId, message, rng) {
    const secret = room._firstPlayerSecret;
    if (!secret || !secret.playerIds.includes(actingSessionId)) {
      return false;
    }
    const otherPlayerId = secret.playerIds.find((id) => id !== actingSessionId) || actingSessionId;

    // 1. Rarity Draw (4 face-down cards)
    if (secret.method === FIRST_PLAYER_METHODS.RARITY_DRAW) {
      if (actingSessionId !== secret.activePickerId) {
        return false;
      }
      const slotIndex = Number(message.slotIndex);
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= 4) {
        return false;
      }
      const takenSlots = new Set(Object.values(secret.pickedSlotsByPlayer));
      if (takenSlots.has(slotIndex)) {
        return false;
      }

      secret.pickedSlotsByPlayer[actingSessionId] = slotIndex;
      takenSlots.add(slotIndex);

      // In Single Player, Bot immediately picks one of the 3 remaining face-down cards
      if (room.isBotMatch && room.botSessionId && otherPlayerId === room.botSessionId) {
        const remaining = [0, 1, 2, 3].filter((idx) => !takenSlots.has(idx));
        secret.pickedSlotsByPlayer[otherPlayerId] = pickRandom(remaining, rng);
      }

      const [p0, p1] = secret.playerIds;
      if (
        secret.pickedSlotsByPlayer[p0] !== undefined &&
        secret.pickedSlotsByPlayer[p1] !== undefined
      ) {
        const card0 = secret.secretSlots[secret.pickedSlotsByPlayer[p0]];
        const card1 = secret.secretSlots[secret.pickedSlotsByPlayer[p1]];
        const winnerId = card0.rarityRank > card1.rarityRank ? p0 : p1;
        const loserId = winnerId === p0 ? p1 : p0;
        const seq = ++secret.sequenceId;
        const pickedMap = { ...secret.pickedSlotsByPlayer };
        room._firstPlayerSecret = null;

        const payload = {
          method: FIRST_PLAYER_METHODS.RARITY_DRAW,
          stage: "resolved",
          sequenceId: seq,
          winnerId,
          loserId,
          ...(room.isBotMatch && room.botSessionId === winnerId
            ? { botAutoChoice: FIRST_PLAYER_CHOICES.FIRST }
            : {}),
          rarityDraw: {
            totalSlots: 4,
            activePickerId: "",
            pickedSlotsByPlayer: pickedMap,
            drawnByPlayer: {
              [p0]: card0,
              [p1]: card1,
            },
          },
        };
        publishRollPayload(room, payload);
        this._logDrawWinner(room, winnerId);
        return true;
      }

      secret.activePickerId = otherPlayerId;
      publishRollPayload(room, {
        method: FIRST_PLAYER_METHODS.RARITY_DRAW,
        stage: "picking",
        sequenceId: ++secret.sequenceId,
        winnerId: "",
        loserId: "",
        rarityDraw: {
          totalSlots: 4,
          activePickerId: otherPlayerId,
          pickedSlotsByPlayer: { ...secret.pickedSlotsByPlayer },
        },
      });
      return true;
    }

    // 2. Coin Flip (First Come, First Served; in Single Player human always picks)
    if (secret.method === FIRST_PLAYER_METHODS.COIN) {
      if (room.isBotMatch && room.botSessionId && actingSessionId === room.botSessionId) {
        return false;
      }
      const chosenFace = String(message.coinFace || "").trim().toLowerCase();
      if (!VALID_COIN_FACES.has(chosenFace)) {
        return false;
      }
      const remainingFace =
        chosenFace === COIN_FACES.HEADS ? COIN_FACES.TAILS : COIN_FACES.HEADS;
      const assignedFaces = {
        [actingSessionId]: chosenFace,
        [otherPlayerId]: remainingFace,
      };
      const resultFace = rng() < 0.5 ? COIN_FACES.HEADS : COIN_FACES.TAILS;
      const winnerId = resultFace === chosenFace ? actingSessionId : otherPlayerId;
      const loserId = winnerId === actingSessionId ? otherPlayerId : actingSessionId;
      const seq = ++secret.sequenceId;
      room._firstPlayerSecret = null;

      publishRollPayload(room, {
        method: FIRST_PLAYER_METHODS.COIN,
        stage: "resolved",
        sequenceId: seq,
        winnerId,
        loserId,
        ...(room.isBotMatch && room.botSessionId === winnerId
          ? { botAutoChoice: FIRST_PLAYER_CHOICES.FIRST }
          : {}),
        coin: {
          resultFace,
          assignedFaces,
        },
      });
      this._logDrawWinner(room, winnerId);
      return true;
    }

    // 3. Rock-Paper-Scissors (Secret Choice + Simultaneous Reveal + Tie Reroll)
    if (secret.method === FIRST_PLAYER_METHODS.RPS) {
      if (room.isBotMatch && room.botSessionId && actingSessionId === room.botSessionId) {
        return false;
      }
      const chosenThrow = String(message.rpsThrow || "").trim().toLowerCase();
      if (!VALID_RPS_THROWS.has(chosenThrow)) {
        return false;
      }
      if (secret.rpsChoices[actingSessionId]) {
        return false;
      }

      secret.rpsChoices[actingSessionId] = chosenThrow;

      // In Single Player, Bot selects its throw only AFTER human has clicked
      if (room.isBotMatch && room.botSessionId && otherPlayerId === room.botSessionId) {
        secret.rpsChoices[otherPlayerId] = pickRandom(RPS_THROW_LIST, rng);
      }

      const [p0, p1] = secret.playerIds;
      const t0 = secret.rpsChoices[p0];
      const t1 = secret.rpsChoices[p1];

      if (t0 && t1) {
        if (t0 === t1) {
          secret.tieCount += 1;
          secret.lastTieThrow = t0;
          secret.rpsChoices = {};
          publishRollPayload(room, {
            method: FIRST_PLAYER_METHODS.RPS,
            stage: "picking",
            sequenceId: ++secret.sequenceId,
            winnerId: "",
            loserId: "",
            rpsPicking: {
              lockedPlayerIds: [],
              tieCount: secret.tieCount,
              lastTieThrow: t0,
            },
          });
          return true;
        }

        const p0Won = doesRpsBeat(t0, t1);
        const winnerId = p0Won ? p0 : p1;
        const loserId = p0Won ? p1 : p0;
        const seq = ++secret.sequenceId;
        const finalTieCount = secret.tieCount;
        room._firstPlayerSecret = null;

        publishRollPayload(room, {
          method: FIRST_PLAYER_METHODS.RPS,
          stage: "resolved",
          sequenceId: seq,
          winnerId,
          loserId,
          ...(room.isBotMatch && room.botSessionId === winnerId
            ? { botAutoChoice: FIRST_PLAYER_CHOICES.FIRST }
            : {}),
          rps: {
            [p0]: t0,
            [p1]: t1,
          },
          rpsPicking: {
            lockedPlayerIds: [p0, p1],
            tieCount: finalTieCount,
          },
        });
        this._logDrawWinner(room, winnerId);
        return true;
      }

      publishRollPayload(room, {
        method: FIRST_PLAYER_METHODS.RPS,
        stage: "picking",
        sequenceId: ++secret.sequenceId,
        winnerId: "",
        loserId: "",
        rpsPicking: {
          lockedPlayerIds: Object.keys(secret.rpsChoices),
          tieCount: secret.tieCount,
        },
      });
      return true;
    }

    return false;
  }

  /** @private */
  static _logDrawWinner(room, winnerId) {
    const winner = room.state?.players?.get?.(winnerId);
    if (winner && typeof room.broadcastGameLog === "function") {
      room.broadcastGameLog(
        `${winner.name} won the starting player draw and chooses turn order.`,
      );
    }
  }

  /**
   * Resolves the roll winner's turn-order choice ("first" or "second") and starts Turn 1.
   */
  static resolveChoice(room, actingSessionId, rawChoice, { finalizeFn }) {
    const state = room?.state;
    if (!state || !state.awaitingFirstPlayerChoice || state.winnerId || room._firstPlayerSecret) {
      return false;
    }

    const winnerId = state.firstPlayerRollWinnerId;
    if (!winnerId) return false;

    const isWinnerActing = actingSessionId === winnerId;
    const isHumanConfirmingBotWin = Boolean(
      room.isBotMatch &&
        room.botSessionId &&
        winnerId === room.botSessionId &&
        (!room.humanSessionId || actingSessionId === room.humanSessionId),
    );

    if (!isWinnerActing && !isHumanConfirmingBotWin) {
      logger.warn(
        `[FirstPlayerService] Rejected unauthorized first-player choice from '${actingSessionId}' (expected '${winnerId}').`,
      );
      return false;
    }

    let effectiveChoice =
      String(rawChoice || "").trim().toLowerCase() === FIRST_PLAYER_CHOICES.SECOND
        ? FIRST_PLAYER_CHOICES.SECOND
        : FIRST_PLAYER_CHOICES.FIRST;

    if (isHumanConfirmingBotWin) {
      effectiveChoice = FIRST_PLAYER_CHOICES.FIRST;
    }

    const playerIds = Array.from(state.players.keys());
    const otherPlayerId = playerIds.find((id) => id !== winnerId) || winnerId;
    const startingClientId =
      effectiveChoice === FIRST_PLAYER_CHOICES.SECOND ? otherPlayerId : winnerId;

    const divertedIds = Array.isArray(room._initialDivertedLostSoulIds)
      ? [...room._initialDivertedLostSoulIds]
      : [];
    room._initialDivertedLostSoulIds = null;
    state.awaitingFirstPlayerChoice = false;

    finalizeFn(room, startingClientId, divertedIds);
    return true;
  }
}

module.exports = { FirstPlayerService };
