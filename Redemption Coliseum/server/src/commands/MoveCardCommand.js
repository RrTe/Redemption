const { BaseCommand } = require("./BaseCommand");
const { moveCard, getZoneCollection } = require("../services/cardService");
const { MoveCardSnapshotHelper } = require("./MoveCardSnapshotHelper");
const { BattleTriggerService } = require("../services/BattleTriggerService");
const { BattleService } = require("../services/BattleService");
const { SpecialInitiativeService } = require("../services/SpecialInitiativeService");
const { SpecialInitiativeRuleHelper } = require("../services/SpecialInitiativeRuleHelper");
const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
const { AttachedCardService } = require("../ast/AttachedCardService");
const { EffectMutationReverser } = require("../ast/EffectMutationReverser");
const { PhasePlayTracker } = require("../services/PhasePlayTracker");
const { RestrictService } = require("../services/RestrictService");
const { AST_ACTIONS } = require("../../../shared/astConstants");
const { VictoryService } = require("../services/VictoryService");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const { MovementRules, PLAY_RULE_ERRORS } = require("../../../shared/rules/MovementRules");
const { ZONES } = require("../../../shared/zones");
const logger = require("../utils/logger");

const NON_PLAY_ZONES = new Set([
  ZONES.HAND,
  ZONES.DECK,
  ZONES.RESERVE,
  ZONES.DISCARD,
  ZONES.BANISH,
]);

class MoveCardCommand extends BaseCommand {
  constructor(room, client) {
    super(room, client);
    this.preMoveSnapshot = null;
    this.preBattleFlags = null;
    this.divertedSnapshots = [];
    this.attachedMoveDescriptors = [];
    this.attachedAttachmentChanges = [];
    this._phasePlaySeqs = [];
    this._trackedTurnEnhancementsCount = 0;
    this._trackedTurnTcEnhancementsCount = 0;
    this._redeemedSoulRollback = null;
    this._prevPhaseHoldPlayerId = "";
    this._prevHeldPhaseTransition = null;
    this._deactivatedArtifacts = [];
    this.movedToZone = "";
    this.chronicleTx = null;
    this._undone = false;
  }

  execute(message) {
    if (this.state?.winnerId) return;

    const player = this.state.players.get(this.client.sessionId);
    if (!player) {
      logger.error(
        `[MoveCardCommand] Player not found: ${this.client.sessionId}`,
      );
      return;
    }

    const isArena = Boolean(this.state.isArenaMode ?? this.state.isSandboxMode);
    if (this.state.awaitingFirstPlayerChoice) {
      const failedCardId = message?.cardId ?? (typeof message?.index === "string" ? message.index : null);
      this.client.send("gameToast", {
        message: PLAY_RULE_ERRORS.AWAITING_FIRST_PLAYER,
        type: "warning",
      });
      if (failedCardId) {
        this.client.send("cardMoveFailed", {
          cardId: failedCardId,
          from: message.from,
          to: message.to,
          error: PLAY_RULE_ERRORS.AWAITING_FIRST_PLAYER,
        });
      }
      this.canUndo = false;
      return;
    }
    if (!isArena && this.room._pendingBattleResolution) {
      const failedCardId = message?.cardId ?? (typeof message?.index === "string" ? message.index : null);
      this.client.send("gameToast", {
        message: "Waiting for Lost Soul selection to complete battle resolution!",
        type: "warning",
      });
      if (failedCardId) {
        this.client.send("cardMoveFailed", {
          cardId: failedCardId,
          from: message.from,
          to: message.to,
          error: "Waiting for Lost Soul selection to complete battle resolution!",
        });
      }
      this.canUndo = false;
      return;
    }

    try {
      // 1. Capture snapshot before execution for undo support
      this.preBattleFlags = this.state.battle
        ? {
          rescueAttemptOccurred: Boolean(this.state.battle.rescueAttemptOccurred),
          blockOccurred: Boolean(this.state.battle.blockOccurred),
          blockDeclined: Boolean(this.state.battle.blockDeclined),
          rescueAlreadySucceeded: Boolean(this.state.battle.rescueAlreadySucceeded),
          lastBattleCardPlayerId: this.state.lastBattleCardPlayerId || "",
          initiativeOverridePlayerId: this.state.battle.initiativeOverridePlayerId || "",
          specialInitiativePlayerId: this.state.battle.specialInitiativePlayerId || "",
          consecutivePasses: Number(this.state.battle.consecutivePasses || 0),
        }
        : null;
      this.preBattleEntryMeta = BattleEntryTracker.snapshotBattleMeta(this.state);
      const targetCardId =
        message.cardId ??
        (typeof message.index === "string" ? message.index : null);
      if (targetCardId) {
        const targetCard = this.room.cardLookup.get(targetCardId);
        if (targetCard) {
          const zoneName = targetCard.zone || message.from;
          let fromIndex = -1;
          try {
            const zoneOwner = this.state.players.get(targetCard.controllerId) || player;
            const col = getZoneCollection(zoneOwner, this.state, zoneName);
            if (col && typeof col.findIndex === "function") {
              fromIndex = col.findIndex((c) => c.id === targetCard.id);
            }
          } catch (_e) {
            // Ignore unknown zone fallback
          }
          this.preMoveSnapshot = MoveCardSnapshotHelper.createSnapshot(targetCard, zoneName, player, fromIndex);
        }
      }

      // Strict Special Initiative action lock (Rulebook p. 10 / REG L4622-4633):
      // Enforce BEFORE Dominant-to-Territory redirection so Dominants, Territory plays,
      // and non-SI player moves cannot bypass the SI lock.
      const activeSiPlayerId = this.state.battle?.specialInitiativePlayerId || "";
      if (!isArena && activeSiPlayerId) {
        const siPlayCard = targetCardId ? this.room.cardLookup.get(targetCardId) : null;
        let siError = "";
        if (player.sessionId !== activeSiPlayerId) {
          siError = "Waiting for opponent's Special Initiative!";
        } else if (message.to !== ZONES.BATTLEFIELD || !siPlayCard) {
          siError = "Only Enhancements in Special Initiative!";
        } else {
          const siValidation = SpecialInitiativeRuleHelper.validateEnhancementPlay(this.room, player, siPlayCard);
          if (!siValidation.valid) {
            siError = siValidation.error || "Only Enhancements in Special Initiative!";
          }
        }
        if (siError) {
          this.client.send("gameToast", {
            message: siError,
            type: "warning",
          });
          if (targetCardId) {
            this.client.send("cardMoveFailed", {
              cardId: targetCardId,
              from: message.from,
              to: message.to,
              error: siError,
            });
          }
          this.canUndo = false;
          this.preMoveSnapshot = null;
          return;
        }
      }

      // Standard Mode: manual deck-to-hand draw is disabled (turn-start draws & card effects only).
      if (!isArena && message.from === ZONES.DECK && message.to === ZONES.HAND) {
        const drawError = PLAY_RULE_ERRORS.MANUAL_DRAW_ARENA_ONLY;
        this.client.send("gameToast", {
          message: drawError,
          type: "warning",
        });
        if (targetCardId) {
          this.client.send("cardMoveFailed", {
            cardId: targetCardId,
            from: message.from,
            to: message.to,
            error: drawError,
          });
        }
        this.canUndo = false;
        this.preMoveSnapshot = null;
        return;
      }

      if (message.to === ZONES.BATTLEFIELD) {
        const movedCard = targetCardId ? this.room.cardLookup.get(targetCardId) : null;
        if (movedCard && BattleTriggerService.isDominant(movedCard)) {
          message.to = ZONES.TERRITORY;
        }
      }
      if (message.from === ZONES.HAND && message.to === ZONES.TERRITORY) {
        const movedCard = targetCardId ? this.room.cardLookup.get(targetCardId) : null;
        const targetPlayerId = message.coords?.targetPlayerId || player.sessionId;
        if (movedCard && targetPlayerId === player.sessionId) {
          const effectiveCard = message.inGameType
            ? {
              ...movedCard,
              inGameType: message.inGameType,
              inGameAlignment: message.inGameAlignment || movedCard.inGameAlignment,
            }
            : movedCard;
          message.to = MovementRules.resolveArtifactDropZone(
            effectiveCard,
            message.from,
            message.to,
            { actingPlayerId: player.sessionId, targetPlayerId },
          );
        }
      }
      this.movedToZone = message.to;

      if (!isArena) {
        const candidateCard = targetCardId ? this.room.cardLookup.get(targetCardId) : null;
        let restrictResult = { restricted: false };
        if (candidateCard && PhasePlayTracker.isPlayMove(candidateCard, message.from, message.to)) {
          restrictResult = RestrictService.checkRestriction(this.room, {
            action: AST_ACTIONS.PLAY,
            playerId: player.sessionId,
            card: candidateCard,
            fromZone: message.from,
            toZone: message.to,
          });
        }
        if (!restrictResult.restricted && message.to === ZONES.BATTLEFIELD && candidateCard) {
          const isAttacker = player.sessionId === this.state.activePlayer;
          restrictResult = RestrictService.checkRestriction(this.room, {
            action: isAttacker ? "attack" : "block",
            playerId: player.sessionId,
            card: candidateCard,
            fromZone: message.from,
            toZone: message.to,
          });
        }
        if (!restrictResult.restricted && message.from === ZONES.DECK && message.to === ZONES.HAND) {
          restrictResult = RestrictService.checkRestriction(this.room, {
            action: AST_ACTIONS.DRAW,
            playerId: player.sessionId,
            card: candidateCard,
            fromZone: ZONES.DECK,
            toZone: ZONES.HAND,
          });
        }
        if (restrictResult.restricted) {
          this.client.send("gameToast", { message: restrictResult.reason, type: "warning" });
          if (targetCardId) {
            this.client.send("cardMoveFailed", {
              cardId: targetCardId,
              from: message.from,
              to: message.to,
              error: restrictResult.reason,
            });
          }
          this.canUndo = false;
          this.preMoveSnapshot = null;
          return;
        }

        // Standard Mode: enforce legal card attaching (Weapon -> matching Warrior, or explicit "Place on" ability)
        if (message.coords && message.coords.attachTo) {
          const attachHostCard = this.room.cardLookup.get(message.coords.attachTo);
          const effectiveAttachCard =
            candidateCard && (message.inGameType || message.inGameAlignment)
              ? {
                  ...candidateCard,
                  inGameType: message.inGameType || candidateCard.inGameType,
                  inGameAlignment: message.inGameAlignment || candidateCard.inGameAlignment,
                }
              : candidateCard;
          const attachCheck = MovementRules.canAttachCardToTarget(effectiveAttachCard, attachHostCard, {
            matchesPlaceOnEffect: (srcCard, hostCard) =>
              this._matchesPlaceOnAbility(srcCard, hostCard, player),
          });
          if (!attachCheck.valid) {
            const attachErr = attachCheck.error || PLAY_RULE_ERRORS.ILLEGAL_ATTACH;
            this.client.send("gameToast", { message: attachErr, type: "warning" });
            if (targetCardId) {
              this.client.send("cardMoveFailed", {
                cardId: targetCardId,
                from: message.from,
                to: message.to,
                error: attachErr,
              });
            }
            this.canUndo = false;
            this.preMoveSnapshot = null;
            return;
          }
        }
      }
      const attachedBeforeMove =
        targetCardId && message.from !== message.to
          ? AttachedCardService.collectAttachedCards(this.room, targetCardId)
          : [];

      const result = moveCard(
        player,
        this.state,
        this.room.cardLookup,
        message.from,
        message.to,
        message.cardId ?? message.index ?? 0,
        message.count ?? 1,
        message.coords,
        message.inGameType,
        message.inGameAlignment,
        { actingPlayerId: player.sessionId },
      );

      // Early exit if move validation failed
      if (result.error) {
        this.client.send("gameToast", {
          message: result.error,
          type: "warning",
        });
        const failedCardId = message.cardId ?? (result.card ? result.card.id : null);
        if (failedCardId) {
          this.client.send("cardMoveFailed", {
            cardId: failedCardId,
            from: message.from,
            to: message.to,
            error: result.error,
          });
        }
        this.canUndo = false;
        this.preMoveSnapshot = null;
        return;
      }

      const movedCards = result.movedCards || [];
      const divertedCards = result.divertedCards || [];
      const movedCardId = message.cardId ?? (movedCards[0]?.id || null);

      if (movedCardId) {
        const movedCard = this.room.cardLookup.get(movedCardId);

        // A. DETACH
        if (movedCard && movedCard.attachedTo) {
          movedCard.attachedTo = null;
        }

        // B. CARRY CHILDREN / ATTACHED CARDS (REG 515-530)
        let attachedFollowLogs = [];
        if (movedCard && message.from !== message.to && attachedBeforeMove.length > 0) {
          const destOwner = this.state.players.get(movedCard.controllerId || movedCard.ownerId) || player;
          const followRes = AttachedCardService.handleMovedHost(this.room, movedCard, {
            toZone: movedCard.zone || message.to,
            destPlayer: destOwner,
            action: "",
            position: message.coords?.position || null,
            attachedCards: attachedBeforeMove,
          });
          this.attachedMoveDescriptors = followRes.movedDescriptors;
          this.attachedAttachmentChanges = followRes.attachmentChanges;
          attachedFollowLogs = followRes.logEntries;
        }

        // C. ATTACH
        if (message.coords && message.coords.attachTo) {
          const targetCard = this.room.cardLookup.get(message.coords.attachTo);
          if (movedCard && targetCard) {
            movedCard.attachedTo = targetCard.id;
          }
        }

        if (attachedFollowLogs.length > 0) {
          this._attachedFollowLogs = attachedFollowLogs;
        }
      }

      // Events & Logging
      if (movedCards.length > 0 || divertedCards.length > 0) {
        if (!this.preMoveSnapshot && movedCards[0]) {
          this.preMoveSnapshot = MoveCardSnapshotHelper.createSnapshot(movedCards[0], message.from, player);
        }
        if (divertedCards.length > 0) {
          if (this.preMoveSnapshot && divertedCards.some((c) => c.id === this.preMoveSnapshot.cardId)) {
            this.preMoveSnapshot = null;
          }
          this.divertedSnapshots = divertedCards.map((card) =>
            MoveCardSnapshotHelper.createDeckSnapshot(card, player)
          );
        }
        this.canUndo = true;
        logger.info(
          `[MoveCardCommand] Move succeeded (moved: ${movedCards.length}, diverted: ${divertedCards.length}). canUndo set to TRUE.`,
        );
      }

      // Only trigger draw animation when source is DECK
      if (message.from === ZONES.DECK && movedCards.length > 0) {
        this.client.send("cardsDrawn", {
          cardIds: movedCards.map((c) => c.id),
        });
      }

      // Use the descriptive log entry returned by cardService
      if (result.logEntry) {
        this.room.broadcastGameLog(result.logEntry);
      }
      if (Array.isArray(this._attachedFollowLogs) && this._attachedFollowLogs.length > 0) {
        this._attachedFollowLogs.forEach((msg) => this.room.broadcastGameLog(msg));
        this._attachedFollowLogs = [];
      }

      if (movedCards.length > 0) {
        for (const mc of movedCards) {
          if (PhasePlayTracker.isPlayMove(mc, message.from, mc.zone || message.to)) {
            RestrictService.recordActionUsage(this.room, {
              action: AST_ACTIONS.PLAY,
              playerId: player.sessionId,
              card: mc,
              fromZone: message.from,
              toZone: mc.zone || message.to,
            });
            const seq = PhasePlayTracker.recordCardPlayed(this.room, mc, player.sessionId, {
              fromZone: message.from,
              toZone: mc.zone || message.to,
            });
            if (seq) this._phasePlaySeqs.push(seq);
          }
        }
      }

      // Track non-schema Enhancements played during the active turn (e.g. Proud Pharisee play_advantage)
      const isPlayedToField =
        [ZONES.BATTLEFIELD, ZONES.TERRITORY].includes(message.to) &&
        ![ZONES.BATTLEFIELD, ZONES.TERRITORY].includes(message.from);
      if (isPlayedToField && movedCards.length > 0) {
        const enhPlayed = movedCards.filter(
          (c) => BattleTriggerService.isGoodEnhancement(c) || BattleTriggerService.isEvilEnhancement(c)
        ).length;
        if (enhPlayed > 0) {
          if (!this.room._turnPlayedEnhancements) {
            this.room._turnPlayedEnhancements = {};
          }
          this.room._turnPlayedEnhancements[player.sessionId] =
            (this.room._turnPlayedEnhancements[player.sessionId] || 0) + enhPlayed;
          this._trackedTurnEnhancementsCount = enhPlayed;
        }
        if (message.to === ZONES.TERRITORY && message.from !== ZONES.TERRITORY) {
          const tcPlayed = movedCards.filter((c) => {
            if (!BattleTriggerService.isGoodEnhancement(c) && !BattleTriggerService.isEvilEnhancement(c)) return false;
            return MovementRules.isTerritoryClass(c) && !MovementRules.isWeaponClass(c);
          }).length;
          if (tcPlayed > 0) {
            if (!this.state._turnPlayedTerritoryEnhancements) {
              this.state._turnPlayedTerritoryEnhancements = {};
            }
            this.state._turnPlayedTerritoryEnhancements[player.sessionId] =
              (this.state._turnPlayedTerritoryEnhancements[player.sessionId] || 0) + tcPlayed;
            this._trackedTurnTcEnhancementsCount = tcPlayed;
          }
        }
      }

      // ✨ Phase 3: Battlefield & Battle Entry Triggers (wrapped in Undo transaction)
      if (!result.error) {
        const tx = ChronicleRollbackService.beginTransaction(this.room, { command: "MoveCardCommand" });
        try {
          const wasSpecialInitiativePlay = Boolean(
            this.state.battle?.specialInitiativePlayerId === player.sessionId && movedCards.length > 0
          );
          if (wasSpecialInitiativePlay) {
            SpecialInitiativeService.consumeSpecialInitiativeOnPlay(this.room, player, movedCards[0]);
          }
          const triggerMessage = wasSpecialInitiativePlay ? { ...message, _prependChronicle: true } : message;
          let enqueuedAnySiTrigger = false;
          if (message.to === ZONES.BATTLEFIELD && message.from !== ZONES.BATTLEFIELD) {
            for (const card of movedCards) {
              BattleService.recordCharacterEnteredBattle(
                this.room,
                player,
                card,
                message.from,
                message.to
              );
              // REG Ability Activation Order Step 1: verify battle statuses before Step 2-8 abilities
              BattleService.onCardEnteredBattle(this.room, player, card, message.to, {
                fromZone: message.from,
                entryAlreadyRecorded: true,
                deferTriggerEvents: true,
              });
            }
            const triggerResults = BattleTriggerService.onCardEnteredBattlefield(
              this.room,
              player,
              movedCards,
              triggerMessage
            );
            enqueuedAnySiTrigger = Array.isArray(triggerResults) && triggerResults.some((r) => Boolean(r?.triggered));
          } else if (message.from === ZONES.BATTLEFIELD || message.to === ZONES.BATTLEFIELD) {
            BattleService.recalculate(this.room);
          } else if (
            (movedCards[0]?.zone || message.to) === ZONES.LAND_OF_BONDAGE
          ) {
            BattleService.syncBattleTypeOnLostSoulMove(
              this.room,
              movedCards.map((c) => ({ cardId: c.id, toZone: c.zone || message.to }))
            );
          }

          const movedToZone = movedCards[0]?.zone || message.to;

          // Dominant play trigger from HAND to play zones only (never on discard/banish/etc.)
          const dominantPlayedIds = [];
          if (message.from === ZONES.HAND && movedCards.length > 0 && !NON_PLAY_ZONES.has(movedToZone)) {
            for (const card of movedCards) {
              const cardZone = card.zone || movedToZone;
              if (BattleTriggerService.isDominant(card) && !NON_PLAY_ZONES.has(cardZone)) {
                dominantPlayedIds.push(card.id);
                const domRes = BattleTriggerService.onDominantPlayed(this.room, player, card, triggerMessage);
                if (domRes?.triggered) enqueuedAnySiTrigger = true;
              }
            }
          }

          // Territory-play triggers (non-dominant plays into Territory or Set-Aside)
          if (
            (movedToZone === ZONES.TERRITORY || movedToZone === ZONES.SET_ASIDE) &&
            ![ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.SET_ASIDE].includes(message.from) &&
            movedCards.length > 0
          ) {
            const { TerritoryPlayTriggerService } = require("../services/TerritoryPlayTriggerService");
            TerritoryPlayTriggerService.emitTerritoryPlayTriggers(this.room, player, movedCards, {
              excludeCardIds: dominantPlayedIds,
              toZone: movedToZone,
            });
          } else if (movedToZone === ZONES.ARTIFACT && movedCards.length > 0) {
            const activeArtifacts = movedCards.filter((c) => c && !c.isFaceDown && c.isFaceUp !== false);
            if (activeArtifacts.length > 0) {
              if (!isArena) {
                const activeIds = new Set(activeArtifacts.map((c) => c.id));
                const { StaticAbilityService } = require("../services/StaticAbilityService");
                for (const existing of Array.from(player[ZONES.ARTIFACT] || [])) {
                  if (!existing || activeIds.has(existing.id)) continue;
                  if (!existing.isFaceDown && existing.isFaceUp !== false) {
                    this._deactivatedArtifacts.push({
                      cardId: existing.id,
                      prevIsFaceDown: Boolean(existing.isFaceDown),
                      prevIsFaceUp: Boolean(existing.isFaceUp),
                    });
                    existing.isFaceDown = true;
                    existing.isFaceUp = false;
                    StaticAbilityService.deactivateForCard(this.room, existing);
                  }
                }
              }
              const { TerritoryPlayTriggerService } = require("../services/TerritoryPlayTriggerService");
              TerritoryPlayTriggerService.emitArtifactActivationTriggers(this.room, player, activeArtifacts, {
                enteredPlayCards: message.from !== ZONES.ARTIFACT ? activeArtifacts : [],
              });
            }
          } else if (
            !isArena &&
            message.from === ZONES.HAND &&
            movedToZone === ZONES.DISCARD &&
            movedCards.length > 0
          ) {
            const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
            const { TriggeredEffectService } = require("../services/TriggeredEffectService");
            const trigCtx = { subjectCards: movedCards, triggerSourceCard: null, extraSourceCards: movedCards };
            TriggeredEffectService.emitEvent(this.room, AST_TRIGGER_EVENTS.ON_DISCARD, trigCtx);
            TriggeredEffectService.emitEvent(this.room, AST_TRIGGER_EVENTS.ON_DISCARDED, trigCtx);
          }

          // If an SI play enqueued nothing while other Chronicle items remain, advance Chronicle so it never stalls
          if (
            wasSpecialInitiativePlay &&
            !enqueuedAnySiTrigger &&
            this.state.effectChronicle?.items?.length > 0 &&
            !this.state.battle?.specialInitiativePlayerId
          ) {
            const { EffectChronicleService } = require("../services/EffectChronicleService");
            EffectChronicleService.advanceChronicle(this.room);
          }

          if (
            movedCards.length > 0 &&
            message.from !== message.to &&
            this.state.phaseHoldPlayerId === player.sessionId
          ) {
            this._prevPhaseHoldPlayerId = this.state.phaseHoldPlayerId;
            this._prevHeldPhaseTransition = this.room._heldPhaseTransition
              ? { ...this.room._heldPhaseTransition }
              : null;
            this.state.phaseHoldPlayerId = "";
            this.room._heldPhaseTransition = null;
          }

          // Direct card moves into Land of Redemption: sync redeemedSouls and check 5-soul victory in Standard Mode
          if (
            movedCards.length > 0 &&
            (movedCards[0].zone || message.to) === ZONES.LAND_OF_REDEMPTION &&
            message.from !== ZONES.LAND_OF_REDEMPTION
          ) {
            const destPlayer = this.state.players.get(movedCards[0].controllerId) || player;
            this._redeemedSoulRollback = {
              playerId: destPlayer.sessionId,
              prevRedeemedSouls: Number(destPlayer.redeemedSouls || 0),
            };
            VictoryService.syncRedeemedSouls(destPlayer, { delta: movedCards.length });
            VictoryService.checkVictory(this.room, {
              preferredWinnerId: destPlayer.sessionId,
              reason: "souls",
            });
          }
        } finally {
          this.chronicleTx = ChronicleRollbackService.endTransaction(this.room, tx);
        }
      }
    } catch (err) {
      this.canUndo = false;
      logger.error(`[MoveCardCommand] Error:`, err);
      if (message && message.cardId) {
        this.client.send("cardMoveFailed", {
          cardId: message.cardId,
          from: message.from,
          to: message.to,
          error: "Internal move error",
        });
      }
    }
  }

  undo() {
    if (this._undone) return;
    this._undone = true;

    const player = this.state.players.get(this.client.sessionId);
    if (!player) return;

    if (this.chronicleTx) {
      ChronicleRollbackService.rollbackTransaction(this.room, this.chronicleTx, player, {
        restoreBattleState: false,
        skipBattleRecalc: true,
        reprompt: false,
      });
    }

    if (this._phasePlaySeqs.length > 0) {
      for (const seq of this._phasePlaySeqs) {
        PhasePlayTracker.removeBySequence(this.room, seq);
      }
      this._phasePlaySeqs = [];
    }

    if (this.preMoveSnapshot) {
      MoveCardSnapshotHelper.undoSingleCard(this.room, this.state, this.preMoveSnapshot, player);
    }

    if (this._deactivatedArtifacts.length > 0) {
      const { StaticAbilityService } = require("../services/StaticAbilityService");
      const reactivateCards = [];
      for (const rec of this._deactivatedArtifacts) {
        const art = this.room.cardLookup?.get?.(rec.cardId);
        if (!art) continue;
        art.isFaceDown = rec.prevIsFaceDown;
        art.isFaceUp = rec.prevIsFaceUp;
        if (!art.isFaceDown && art.isFaceUp !== false && art.zone === ZONES.ARTIFACT) {
          reactivateCards.push(art);
        }
      }
      this._deactivatedArtifacts = [];
      if (reactivateCards.length > 0) {
        StaticAbilityService.activateForCards(this.room, player, reactivateCards);
      }
    }

    if (this.attachedMoveDescriptors.length > 0 || this.attachedAttachmentChanges.length > 0) {
      EffectMutationReverser.revertSnapshot(
        this.room,
        {
          movedCards: this.attachedMoveDescriptors,
          attachmentChanges: this.attachedAttachmentChanges,
        },
        player
      );
      this.attachedMoveDescriptors = [];
      this.attachedAttachmentChanges = [];
    }

    if (this.divertedSnapshots && this.divertedSnapshots.length > 0) {
      for (let i = this.divertedSnapshots.length - 1; i >= 0; i--) {
        MoveCardSnapshotHelper.undoSingleCard(this.room, this.state, this.divertedSnapshots[i], player);
      }
    }

    if (this._trackedTurnEnhancementsCount > 0 && this.room._turnPlayedEnhancements) {
      const current = this.room._turnPlayedEnhancements[player.sessionId] || 0;
      this.room._turnPlayedEnhancements[player.sessionId] = Math.max(
        0,
        current - this._trackedTurnEnhancementsCount
      );
      this._trackedTurnEnhancementsCount = 0;
    }

    if (this._trackedTurnTcEnhancementsCount > 0 && this.state._turnPlayedTerritoryEnhancements) {
      const currentTc = this.state._turnPlayedTerritoryEnhancements[player.sessionId] || 0;
      this.state._turnPlayedTerritoryEnhancements[player.sessionId] = Math.max(
        0,
        currentTc - this._trackedTurnTcEnhancementsCount
      );
      this._trackedTurnTcEnhancementsCount = 0;
    }

    if (this._redeemedSoulRollback) {
      const targetPlayer = this.state.players.get(this._redeemedSoulRollback.playerId);
      if (targetPlayer) {
        targetPlayer.redeemedSouls = this._redeemedSoulRollback.prevRedeemedSouls;
      }
      this._redeemedSoulRollback = null;
    }

    if (this._prevPhaseHoldPlayerId) {
      this.state.phaseHoldPlayerId = this._prevPhaseHoldPlayerId;
      this.room._heldPhaseTransition = this._prevHeldPhaseTransition;
      this._prevPhaseHoldPlayerId = "";
      this._prevHeldPhaseTransition = null;
    }

    const touchedBattlefield =
      this.preMoveSnapshot?.fromZone === ZONES.BATTLEFIELD ||
      this.movedToZone === ZONES.BATTLEFIELD ||
      Boolean(this.chronicleTx?.entries?.length);

    if (touchedBattlefield) {
      if (this.preBattleFlags && this.state.battle) {
        this.state.battle.rescueAttemptOccurred = this.preBattleFlags.rescueAttemptOccurred;
        this.state.battle.blockOccurred = this.preBattleFlags.blockOccurred;
        this.state.battle.blockDeclined = Boolean(this.preBattleFlags.blockDeclined);
        this.state.battle.rescueAlreadySucceeded = Boolean(this.preBattleFlags.rescueAlreadySucceeded);
        this.state.lastBattleCardPlayerId = this.preBattleFlags.lastBattleCardPlayerId;
        this.state.battle.initiativeOverridePlayerId = this.preBattleFlags.initiativeOverridePlayerId;
        this.state.battle.specialInitiativePlayerId = this.preBattleFlags.specialInitiativePlayerId;
        this.state.battle.consecutivePasses = Number(this.preBattleFlags.consecutivePasses || 0);
        if (!this.state.battle.specialInitiativePlayerId) {
          this.room._pendingSpecialInitiativeItem = null;
        }
      }
      if (this.preBattleEntryMeta) {
        BattleEntryTracker.restoreBattleMeta(this.state, this.preBattleEntryMeta);
      }
      BattleService.recalculate(this.room);
    }

    if (this.room.state?.effectChronicle?.items?.length > 0 && this.room.abilityResolver?.repromptItem) {
      this.room.abilityResolver.repromptItem(this.room.state.effectChronicle.items[0]);
    }
  }

  /**
   * Checks whether `srcCard` explicitly has a `place` on-card AST effect matching `hostCard`
   * (or falls back to card text when no AST entry exists for synthetic test cards).
   *
   * @param {object} srcCard Card being attached.
   * @param {object} hostCard Target card in play.
   * @param {object} player Acting player.
   * @returns {boolean} True if `srcCard` has a matching "Place on" ability.
   */
  _matchesPlaceOnAbility(srcCard, hostCard, player) {
    if (!srcCard || !hostCard) return false;
    const NON_ATTACH_DESTINATIONS = new Set([
      ZONES.TERRITORY,
      ZONES.ARTIFACT,
      ZONES.DECK,
      ZONES.DISCARD,
      ZONES.BANISH,
      ZONES.RESERVE,
      ZONES.HAND,
      ZONES.SET_ASIDE,
      ZONES.LAND_OF_BONDAGE,
      ZONES.LAND_OF_REDEMPTION,
      "discard_pile",
      "reserve_pile",
    ]);

    if (srcCard.templateId) {
      const { AbilityLookup } = require("../ast/AbilityLookup");
      const { TargetSelectionService } = require("../ast/TargetSelectionService");
      const abilities = AbilityLookup.resolveAbilities(srcCard.templateId, {
        card: srcCard,
        inGameType: srcCard.inGameType,
        inGameAlignment: srcCard.inGameAlignment,
        includePassiveModifiers: false,
      });
      if (Array.isArray(abilities) && abilities.length > 0) {
        return abilities.some((ab) =>
          (ab.effects || []).some((ef) => {
            if (!ef || ef.action !== AST_ACTIONS.PLACE) return false;
            const dest = String(ef.destination || "").toLowerCase().trim();
            if (dest && NON_ATTACH_DESTINATIONS.has(dest)) return false;
            if (!ef.target) return false;
            return TargetSelectionService.matchesFilter(hostCard, ef.target, {
              room: this.room,
              actingPlayer: player,
              sourceCard: srcCard,
              actionType: AST_ACTIONS.PLACE,
              candidateZone: hostCard.zone,
              candidateOwnerId: hostCard.controllerId || hostCard.ownerId || "",
            });
          })
        );
      }
    }

    return MovementRules.hasExplicitPlaceOnText(srcCard);
  }
}

module.exports = { MoveCardCommand };

