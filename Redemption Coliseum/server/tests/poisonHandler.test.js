// server/tests/poisonHandler.test.js
const { ZONES } = require("../../shared/zones");
const { AST_ACTIONS } = require("../../shared/astConstants");
const { PoisonHandler } = require("../src/ast/handlers/PoisonHandler");
const { EffectMutationReverser } = require("../src/ast/EffectMutationReverser");
const MatchService = require("../src/services/MatchService");

function makeCard(overrides = {}) {
  const card = {
    id: overrides.id || "c1",
    templateId: "",
    controllerId: overrides.controllerId || "p1",
    originalOwnerId: overrides.originalOwnerId || overrides.controllerId || "p1",
    Name: overrides.Name || "Test Character",
    Type: overrides.Type || "Hero",
    Alignment: overrides.Alignment || "Good",
    Brigade: "Blue",
    Strength: "5",
    Toughness: "5",
    IsCharacter: true,
    zone: overrides.zone || ZONES.TERRITORY,
    isProtected: Boolean(overrides.isProtected),
    isImmune: Boolean(overrides.isImmune),
    counters: new Map(),
    ...overrides,
  };
  card.clone = () => makeCard({ ...card, counters: new Map(card.counters) });
  return card;
}

function makeRoom() {
  const p1 = {
    sessionId: "p1",
    name: "Alice",
    turn: 1,
    hand: [],
    deck: [],
    discard: [],
    reserve: [],
    banish: [],
    territory: [],
    land_of_bondage: [],
    land_of_redemption: [],
  };
  const state = {
    players: new Map([["p1", p1]]),
    battlefield: [],
    activePlayer: "p1",
    currentPhase: "upkeep",
    round: 1,
  };
  const cardLookup = new Map();
  const logs = [];
  const room = {
    state,
    cardLookup,
    broadcastGameLog: (msg) => logs.push(msg),
    broadcast: () => {},
  };
  return { room, p1, logs };
}

describe("PoisonHandler & Upkeep poison expiry (REG p. 76-77)", () => {
  test("sets poison counters, skips protected/immune targets, and supports Undo rollback", () => {
    const { room, p1 } = makeRoom();
    const hero = makeCard({ id: "h1", Name: "Gideon" });
    const protectedHero = makeCard({ id: "h2", Name: "Moses", isProtected: true });
    p1.territory.push(hero, protectedHero);
    room.cardLookup.set(hero.id, hero);
    room.cardLookup.set(protectedHero.id, protectedHero);

    const res = PoisonHandler.execute({
      room,
      player: p1,
      effect: { action: AST_ACTIONS.POISON, value: 3 },
      options: { targetCardIds: [hero.id, protectedHero.id] },
    });

    expect(res.success).toBe(true);
    expect(hero.counters.get("poison")).toBe(3);
    expect(protectedHero.counters.get("poison")).toBeUndefined();

    // Undo deletes the newly added poison counter
    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
    expect(hero.counters.has("poison")).toBe(false);
  });

  test("decrements poison counters during Upkeep and discards character when reaching 0 (unless protected)", () => {
    const { room, p1 } = makeRoom();
    const hero = makeCard({ id: "h_vuln", Name: "Vulnerable Hero" });
    hero.counters.set("poison", 2);
    const immuneHero = makeCard({ id: "h_imm", Name: "Immune Hero", isImmune: true });
    immuneHero.counters.set("poison", 1);

    p1.territory.push(hero, immuneHero);
    room.cardLookup.set(hero.id, hero);
    room.cardLookup.set(immuneHero.id, immuneHero);

    // First upkeep: 2 -> 1 (stays), 1 -> 0 (immune stays)
    MatchService.handleUpkeepPhase(room);
    expect(hero.counters.get("poison")).toBe(1);
    expect(hero.zone).toBe(ZONES.TERRITORY);
    expect(immuneHero.counters.has("poison")).toBe(false);
    expect(immuneHero.zone).toBe(ZONES.TERRITORY);

    // Second upkeep: 1 -> 0 (vulnerable hero is discarded)
    MatchService.handleUpkeepPhase(room);
    expect(p1.territory.some((c) => c.id === hero.id)).toBe(false);
    expect(p1.discard.some((c) => c.id === hero.id)).toBe(true);
  });

  test("immediately discards target when poison value is 0 and Undo restores card & counter", () => {
    const { room, p1 } = makeRoom();
    const hero = makeCard({ id: "h_zero", Name: "Samson" });
    hero.counters.set("poison", 1);
    p1.territory.push(hero);
    room.cardLookup.set(hero.id, hero);

    const res = PoisonHandler.execute({
      room,
      player: p1,
      effect: { action: AST_ACTIONS.POISON, value: 0 },
      options: { targetCardIds: [hero.id] },
    });

    expect(res.success).toBe(true);
    expect(p1.territory.some((c) => c.id === hero.id)).toBe(false);
    expect(p1.discard.some((c) => c.id === hero.id)).toBe(true);

    // Undo restores card back to territory AND restores poison counter to 1
    EffectMutationReverser.revertSnapshot(room, res.snapshot, p1, { isUndo: true });
    expect(p1.territory.some((c) => c.id === hero.id)).toBe(true);
    expect(room.cardLookup.get(hero.id).counters.get("poison")).toBe(1);
  });
});
