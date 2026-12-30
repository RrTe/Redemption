// server/tests/sprintCFeatures.test.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ZONES } = require("../../shared/zones");
const { PHASES } = require("../../shared/phases");
const { AST_ACTIONS } = require("../../shared/astConstants");
const { CHRONICLE_STATUS } = require("../../shared/effectChronicleConstants");
const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../src/services/AbilityExecutionLedger");
const { NegateSuppressionService, SUPPRESSION_DURATIONS } = require("../src/services/NegateSuppressionService");
const { NegateStatusService } = require("../src/services/NegateStatusService");
const { ChronicleHistoryService } = require("../src/services/ChronicleHistoryService");
const { EffectChronicleService } = require("../src/services/EffectChronicleService");
const { TelemetryService, MAX_FILE_BYTES } = require("../src/services/TelemetryService");
const { CreateTokenHandler } = require("../src/ast/handlers/CreateTokenHandler");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const { moveCard } = require("../src/services/cardService");

function makePlayer(sessionId, name, turn = 1) {
  return {
    sessionId,
    name,
    turn,
    hand: [],
    deck: [],
    discard: [],
    reserve: [],
    banish: [],
    territory: [],
    land_of_bondage: [],
    land_of_redemption: [],
  };
}

function makeRoom(roomId = "room_test_c") {
  const p1 = makePlayer("p1", "Alice", 1);
  const p2 = makePlayer("p2", "Bob", 1);
  const players = new Map([
    ["p1", p1],
    ["p2", p2],
  ]);
  const cardLookup = new Map();
  const state = {
    players,
    battlefield: [],
    activePlayer: "p1",
    currentPhase: PHASES.BATTLE,
    round: 1,
    effectChronicle: {
      items: [],
      history: [],
      phaseHistory: [],
      turnNumber: 1,
      turnOwnerName: "Alice",
      phaseOwnerName: "Alice",
      phaseName: "Battle",
      priorityPlayerId: "p1",
      isResolving: false,
    },
  };
  const room = {
    roomId,
    state,
    cardLookup,
    clients: [{ sessionId: "p1" }, { sessionId: "p2" }],
    logs: [],
    broadcastGameLog(msg) {
      this.logs.push(msg);
    },
    broadcast() {},
  };
  state._roomRef = room;
  return { room, p1, p2 };
}

function makeCard(overrides = {}) {
  const card = {
    id: overrides.id || `c_${Math.random().toString(36).slice(2, 8)}`,
    templateId: overrides.templateId || "",
    controllerId: overrides.controllerId || "p1",
    originalOwnerId: overrides.originalOwnerId || overrides.controllerId || "p1",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Blue",
    Strength: "5",
    Toughness: "5",
    Identifier: overrides.Identifier || "",
    Reference: overrides.Reference || "",
    SpecialAbility: "",
    zone: overrides.zone || ZONES.BATTLEFIELD,
    isToken: Boolean(overrides.isToken),
    isNegated: false,
    isFaceDown: false,
    isFlipped: false,
    counters: new Map(),
    ...overrides,
  };
  card.clone = () => makeCard({ ...card, counters: new Map(card.counters) });
  return card;
}

describe("Sprint C Features", () => {
  describe("isNegated sync (Negate, Interrupt, Undo, Phase End)", () => {
    test("sets isNegated true on negate, false on interrupt/pause, true on resume, false on phase end", () => {
      const { room, p1, p2 } = makeRoom();
      const target = makeCard({ id: "hero_1", controllerId: "p1", zone: ZONES.BATTLEFIELD });
      const negSource = makeCard({ id: "ec_neg", controllerId: "p2", Alignment: "Evil", Type: "Evil Character", zone: ZONES.BATTLEFIELD });
      room.state.battlefield.push(target, negSource);
      room.cardLookup.set(target.id, target);
      room.cardLookup.set(negSource.id, negSource);

      // 1. Instant negate via ledger status
      const rec = AbilityExecutionLedger.recordExecution(room, {
        cardId: target.id,
        abilityId: "ab_1",
        controllerId: "p1",
        snapshots: [],
      });
      expect(target.isNegated).toBe(false);

      AbilityExecutionLedger.setStatus(room, rec.execId, EXECUTION_STATUS.NEGATED);
      expect(target.isNegated).toBe(true);

      // 2. Interrupt restores record -> isNegated immediately false
      AbilityExecutionLedger.setStatus(room, rec.execId, EXECUTION_STATUS.ACTIVE);
      expect(target.isNegated).toBe(false);

      // 3. Ongoing negate suppression pauses on interrupt and resumes
      const sup = NegateSuppressionService.registerSuppression(room, {
        sourceCard: negSource,
        controllerId: "p2",
        effect: {
          action: AST_ACTIONS.NEGATE,
          duration: SUPPRESSION_DURATIONS.UNTIL_END_OF_PHASE,
          target: { selection_mode: "manual_controller", scope: ["battle"] },
        },
        targetCardIds: [target.id],
      });
      expect(target.isNegated).toBe(true);

      NegateSuppressionService.pauseSuppression(room, sup.suppressionId);
      expect(target.isNegated).toBe(false);

      NegateSuppressionService.resumeSuppression(room, sup.suppressionId);
      expect(target.isNegated).toBe(true);

      // 4. Undo removes suppression via applyUndoDelta -> isNegated false
      NegateSuppressionService.applyUndoDelta(room, { op: "ADD", suppressionId: sup.suppressionId });
      expect(target.isNegated).toBe(false);

      // 5. Phase end clears ledger-based negation
      AbilityExecutionLedger.setStatus(room, rec.execId, EXECUTION_STATUS.NEGATED);
      expect(target.isNegated).toBe(true);
      AbilityExecutionLedger.advancePhase(room);
      expect(target.isNegated).toBe(false);

      // 6. Clearing a card out of play resets flag
      target.isNegated = true;
      NegateStatusService.clearCard(target);
      expect(target.isNegated).toBe(false);
    });
  });

  describe("CreateTokenHandler, token dissolution, and Undo rollback", () => {
    test("creates Lost Soul token in land_of_bondage and removes cleanly on Undo rollback", () => {
      const { room, p1 } = makeRoom();
      const source = makeCard({
        id: "ls_src",
        Name: 'Lost Soul "Lost Souls" [Proverbs 2:16-17]',
        Type: "Lost Soul",
        Alignment: "Neutral",
        Reference: "Proverbs 2:16-17",
        zone: ZONES.LAND_OF_BONDAGE,
      });
      p1.land_of_bondage.push(source);
      room.cardLookup.set(source.id, source);

      const res = CreateTokenHandler.execute({
        room,
        player: p1,
        card: source,
        effect: {
          action: AST_ACTIONS.CREATE_TOKEN,
          destination: "land_of_bondage",
          target: {
            selection_mode: "automatic_all",
            zone_owner: "controller",
            scope: ["land_of_bondage"],
            target_type: "lost_soul",
            identifiers: ["Token"],
            count: { fixed_value: 1 },
          },
        },
      });

      expect(res.success).toBe(true);
      expect(p1.land_of_bondage.length).toBe(2);
      const token = p1.land_of_bondage[1];
      expect(token.isToken).toBe(true);
      expect(token.zone).toBe(ZONES.LAND_OF_BONDAGE);
      expect(token.Name.toLowerCase()).toContain("lost soul");
      expect(room.cardLookup.get(token.id)).toBeDefined();

      // Undo rollback deletes the created token
      EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
      expect(p1.land_of_bondage.length).toBe(1);
      expect(room.cardLookup.get(token.id)).toBeUndefined();
    });

    test("resolves Wicked Spirit Token card data & ImageFile when The Accumulator (GoC) creates 7 tokens", () => {
      const { partitionTerritoryBoardCards } = require("../../shared/rules/BoardZoneProjection");
      const { cardDatabase } = require("../src/data/cardDatabase");
      const { CardFactory } = require("../src/factories/CardFactory");
      const { room, p1 } = makeRoom();

      const accumDef = cardDatabase.find((c) => String(c.id) === "-1117292569");
      expect(accumDef).toBeDefined();
      const accumulator = CardFactory.createCard(accumDef, "p1", "accum_1", ZONES.TERRITORY, "p1");
      p1.territory.push(accumulator);
      room.cardLookup.set(accumulator.id, accumulator);

      const res = CreateTokenHandler.execute({
        room,
        player: p1,
        card: accumulator,
        effect: {
          action: AST_ACTIONS.CREATE_TOKEN,
          destination: "territory",
          target: {
            selection_mode: "automatic_self",
            zone_owner: "controller",
            scope: ["territory"],
            target_type: "evil_character",
            alignment: "evil",
            identifiers: ["Token"],
            count: { fixed_value: 7 },
          },
        },
      });

      expect(res.success).toBe(true);
      expect(res.snapshot.createdTokens).toHaveLength(7);
      const tokens = p1.territory.filter((c) => c.isToken);
      expect(tokens).toHaveLength(7);

      for (const tok of tokens) {
        expect(tok.Name).toBe("Wicked Spirit Token");
        expect(tok.ImageFile).toBe("Wicked-Spirit-Token");
        expect(tok.Strength).toBe("1");
        expect(tok.Toughness).toBe("3");
        expect(tok.Brigade).toBe("Orange");
        expect(tok.Gender).toBe("male");
        expect(tok.Alignment).toBe("Evil");
        expect(tok.Identifier).toContain("Demon");
        expect(Array.isArray(tok.ORDIR)).toBe(true);
        expect(tok.ORDIR).toContain("Token");
        expect(tok.inGameType).toBe("Evil Character");
        expect(tok.isFaceUp).toBe(true);
        expect(tok.isFlipped).toBe(false);
      }

      const projection = partitionTerritoryBoardCards(p1);
      expect(projection.evilCharacters.filter((c) => c.isToken)).toHaveLength(7);
      expect(projection.unmanagedCards).toHaveLength(0);
    });

    test("resolves named tokens from target.card_titles and target.identifiers", () => {
      const { room, p1 } = makeRoom();
      const genericSource = makeCard({
        id: "generic_src",
        Name: "Custom Spawner",
        Type: "Evil Character",
        zone: ZONES.TERRITORY,
      });
      p1.territory.push(genericSource);
      room.cardLookup.set(genericSource.id, genericSource);

      const res = CreateTokenHandler.execute({
        room,
        player: p1,
        card: genericSource,
        effect: {
          action: AST_ACTIONS.CREATE_TOKEN,
          destination: "territory",
          target: {
            target_type: "evil_character",
            card_titles: ["Wicked Spirit"],
            count: { fixed_value: 1 },
          },
        },
      });

      expect(res.success).toBe(true);
      const tok = p1.territory.find((c) => c.isToken);
      expect(tok.Name).toBe("Wicked Spirit Token");
      expect(tok.ImageFile).toBe("Wicked-Spirit-Token");
      expect(tok.Strength).toBe("1");
      expect(tok.Toughness).toBe("3");
    });

    test.each([ZONES.HAND, ZONES.DECK, ZONES.DISCARD, ZONES.BANISH, ZONES.RESERVE])(
      "dissolves a token when moved from territory to %s (REG p. 126)",
      (destZone) => {
        const { room, p1 } = makeRoom();
        const tok = makeCard({
          id: `tok_${destZone}`,
          Name: "Evil Character Token",
          Type: "Evil Character Token",
          zone: ZONES.TERRITORY,
          isToken: true,
        });
        p1.territory.push(tok);
        room.cardLookup.set(tok.id, tok);

        const moveRes = moveCard(
          p1,
          room.state,
          room.cardLookup,
          ZONES.TERRITORY,
          destZone,
          tok.id,
          1,
          {},
          "",
          "",
          { isAbilityAction: true, bypassValidation: true },
        );
        expect(moveRes.movedCards.length).toBe(1);
        expect(p1.territory.length).toBe(0);
        expect(p1[destZone].length).toBe(0);
        expect(room.cardLookup.get(tok.id)).toBeUndefined();
      }
    );
  });

  describe("ChronicleHistoryService phase archive & Pass All", () => {
    test("archives phase snapshots with turn/phase/owner metadata and handles passAllItems", () => {
      const { room } = makeRoom();
      const chronicle = room.state.effectChronicle;

      ChronicleHistoryService.syncPhaseMeta(room);
      expect(chronicle.turnNumber).toBe(1);
      expect(chronicle.turnOwnerName).toBe("Alice");
      expect(chronicle.phaseName).toBe("Battle");

      chronicle.items.push(
        { id: "it_1", cardId: "c1", controllerId: "p1", actionType: "draw", title: "Card A", isOptional: true, order: 1 },
        { id: "it_2", cardId: "c2", controllerId: "p1", actionType: "draw", title: "Card B", isOptional: true, order: 2 }
      );

      EffectChronicleService.passAllItems(room, { sessionId: "p1" }, { _isInteractiveRoot: true });
      expect(chronicle.items.length).toBe(0);
      expect(chronicle.history.length).toBe(2);
      expect(chronicle.history.every((h) => h.status === CHRONICLE_STATUS.PASSED)).toBe(true);

      ChronicleHistoryService.purgeHistory(room);
      expect(chronicle.history.length).toBe(0);
      expect(chronicle.phaseHistory.length).toBe(1);
      expect(chronicle.phaseHistory[0].turnNumber).toBe(1);
      expect(chronicle.phaseHistory[0].turnOwnerName).toBe("Alice");
      expect(chronicle.phaseHistory[0].phaseName).toBe("Battle");
      expect(chronicle.phaseHistory[0].items.length).toBe(2);
    });
  });

  describe("TelemetryService compact log & rotation", () => {
    test("writes compact single-line JSONL records without full-state dumps and rotates when oversized", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-telemetry-"));
      TelemetryService.setDirectoryForTesting(tmpDir);
      try {
        const { room } = makeRoom("room_tel_1");
        const ok = TelemetryService.recordEvent(room, {
          actor: "p1",
          action: "play_card",
          cardId: "card_abc",
          targets: ["t1", "t2"],
          outcome: "ok",
        });
        expect(ok).toBe(true);

        const filePath = TelemetryService.getFilePath("room_tel_1");
        const lines = fs.readFileSync(filePath, "utf8").trim().split("\n");
        expect(lines.length).toBe(1);
        const parsed = JSON.parse(lines[0]);
        expect(Object.keys(parsed).sort()).toEqual(["action", "actor", "cardId", "outcome", "phase", "t", "targets", "turn"]);
        expect(parsed.cardId).toBe("card_abc");
        expect(parsed.targets).toEqual(["t1", "t2"]);

        // Force rotation by exceeding MAX_FILE_BYTES
        fs.writeFileSync(filePath, "x".repeat(MAX_FILE_BYTES + 16), "utf8");
        TelemetryService.recordEvent(room, { actor: "p2", action: "pass", outcome: "ok" });
        const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".jsonl"));
        expect(files.length).toBeGreaterThanOrEqual(2);
      } finally {
        TelemetryService.setDirectoryForTesting(null);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
