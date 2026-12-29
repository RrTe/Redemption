// client/src/ui/components/FirstPlayerOverlay.ts
import Phaser from "phaser";
import type { FirstPlayerRollPayload } from "../../../../shared/messages";
import { FIRST_PLAYER_METHODS } from "../../../../shared/firstPlayerConstants.js";
import { UI_STRINGS } from "../../constants/uiStrings";
import { ViewportManager } from "../managers/ViewportManager";
import type { GoldRayBurstController } from "../utils/GoldRayBurstHelper";
import {
  buildCoinPickingStage,
  buildCoinResolvedStage,
  buildDiceShowdownStage,
  buildRarityPickingStage,
  buildRarityResolvedStage,
  buildRpsClashStage,
  buildRpsPickingStage,
  type StageBuildCallbacks,
} from "./FirstPlayerStageBuilder";

const PANEL_BG = 0x160f0a;
const COLISEUM_GOLD = 0xd4af37;
const COLISEUM_BRONZE = 0x9a7842;
const FONT_FAMILY = "'Segoe UI', 'Trebuchet MS', Arial, sans-serif";

const DICE_ANIM_MS = 1380;
const COIN_ANIM_MS = 1360;
const RARITY_FLIP_MS = 920;
const RPS_REVEAL_MS = 720;
const RPS_TIE_SHOW_MS = 1050;
const BOT_AUTO_CONFIRM_MS = 4800;

export interface FirstPlayerOverlayContext {
  roll: FirstPlayerRollPayload;
  mySessionId: string;
  opponentSessionId: string;
  opponentName: string;
  isBotMatch: boolean;
  skipAnimation: boolean;
  onPickRaritySlot: (slotIndex: number) => void;
  onPickCoinFace: (face: "heads" | "tails") => void;
  onPickRpsThrow: (rpsThrow: "rock" | "paper" | "scissors") => void;
  onChoose: (choice: "first" | "second") => void;
  onConfirmBotChoice: () => void;
}

/**
 * Interactive center-table Starting Player Determination overlay in warm Coliseum styling.
 * Leaves `playerHand` at the bottom completely unobstructed so players can inspect
 * their 8-card starting hand via Hover (PC) or Long-Press (Mobile) at all times.
 */
export class FirstPlayerOverlay {
  private scene: Phaser.Scene;
  private root: Phaser.GameObjects.Container;
  private panelBg: Phaser.GameObjects.Graphics;
  private panelHitZone: Phaser.GameObjects.Rectangle;
  private titleText: Phaser.GameObjects.Text;
  private subHintText: Phaser.GameObjects.Text;
  private statusText: Phaser.GameObjects.Text;
  private visualStage: Phaser.GameObjects.Container;
  private actionsContainer: Phaser.GameObjects.Container;

  private activeContext: FirstPlayerOverlayContext | null = null;
  private animTimer: Phaser.Time.TimerEvent | null = null;
  private settleCall: Phaser.Time.TimerEvent | null = null;
  private botConfirmCall: Phaser.Time.TimerEvent | null = null;
  private isAnimating = false;
  private pickSubmitted = false;
  private choiceSubmitted = false;
  private localCoinPick: "heads" | "tails" | null = null;
  private localRpsPick: "rock" | "paper" | "scissors" | null = null;
  private lastAnimatedTieCount = 0;
  private winnerRayAura: GoldRayBurstController | null = null;
  private cardImagesByPlayer = new Map<string, Phaser.GameObjects.Image>();

  private readonly basePanelW = 636;
  private basePanelH = 384;

  constructor(scene: Phaser.Scene) {
    this.scene = scene;
    const resolution = ViewportManager.getTextResolution();

    this.root = scene.add.container(0, 0).setDepth(4500).setVisible(false);
    this.panelBg = scene.add.graphics();
    this.panelHitZone = scene.add
      .rectangle(0, 0, this.basePanelW, this.basePanelH, 0x000000, 0)
      .setInteractive({ useHandCursor: true });
    this.panelHitZone.on("pointerdown", () => {
      if (this.isAnimating) {
        this.skipCurrentAnimation();
      }
    });

    this.titleText = scene.add
      .text(0, 0, "", {
        fontFamily: FONT_FAMILY,
        fontSize: "23px",
        fontStyle: "bold",
        color: "#ffe57f",
        stroke: "#090502",
        strokeThickness: 3.5,
        resolution,
      })
      .setOrigin(0.5)
      .setShadow(1, 2, "rgba(0,0,0,0.85)", 3);

    this.visualStage = scene.add.container(0, -14);

    this.statusText = scene.add
      .text(0, 0, "", {
        fontFamily: FONT_FAMILY,
        fontSize: "17px",
        fontStyle: "bold",
        color: "#fffbeb",
        stroke: "#090502",
        strokeThickness: 2.5,
        align: "center",
        wordWrap: { width: this.basePanelW - 56 },
        resolution,
      })
      .setOrigin(0.5);

    this.actionsContainer = scene.add.container(0, 0);

    this.subHintText = scene.add
      .text(0, 0, UI_STRINGS.FIRST_PLAYER.HAND_INSPECT_HINT, {
        fontFamily: FONT_FAMILY,
        fontSize: "13px",
        fontStyle: "bold",
        color: "#e2d4bc",
        stroke: "#090502",
        strokeThickness: 2,
        align: "center",
        resolution,
      })
      .setOrigin(0.5);

    this.root.add([
      this.panelBg,
      this.panelHitZone,
      this.titleText,
      this.visualStage,
      this.statusText,
      this.actionsContainer,
      this.subHintText,
    ]);
  }

  public show(ctx: FirstPlayerOverlayContext): void {
    this.clearTimersAndAura();
    this.activeContext = ctx;
    this.pickSubmitted = false;
    this.choiceSubmitted = false;

    const isRarity = ctx.roll.method === FIRST_PLAYER_METHODS.RARITY_DRAW;
    this.basePanelH = isRarity ? 416 : 374;
    this.drawPanelChrome();

    this.titleText.setText(
      UI_STRINGS.FIRST_PLAYER.TITLE_BY_METHOD[ctx.roll.method] ||
        UI_STRINGS.FIRST_PLAYER.TITLE_BY_METHOD.dice,
    );
    this.titleText.setY(-this.basePanelH / 2 + 28);
    this.visualStage.setY(isRarity ? -20 : -18);
    this.statusText.setY(this.basePanelH / 2 - 96);
    this.actionsContainer.setY(this.basePanelH / 2 - 50);
    this.subHintText.setY(this.basePanelH / 2 - 17);

    this.reposition(this.scene.scale.width, this.scene.scale.height);
    this.root.setVisible(true);

    if (ctx.roll.stage === "picking") {
      this.renderPickingStage();
    } else if (ctx.skipAnimation) {
      this.renderSettledResult();
    } else {
      this.startResolveAnimation();
    }
  }

  /**
   * Updates a Rarity Draw face-up card sprite once `AssetManager` finishes loading its texture.
   */
  public refreshCardTexture(playerId: string, textureKey: string): void {
    const img = this.cardImagesByPlayer.get(playerId);
    if (!img || !img.scene) return;
    if (this.scene.textures?.exists(textureKey)) {
      const targetW = img.displayWidth;
      const targetH = img.displayHeight;
      img.setTexture(textureKey).setDisplaySize(targetW, targetH);
    }
  }

  /**
   * Dynamically scales and positions the center overlay so `playerHand` at the bottom
   * and top Match HUD remain unobstructed on Desktop, Tablet, and Mobile Landscape.
   */
  public reposition(width: number, height: number): void {
    const isLowHeight = height < 600;
    const maxAvailH = height * (isLowHeight ? 0.65 : 0.57);
    const maxAvailW = width * 0.74;
    const uiScale = Phaser.Math.Clamp(
      Math.min(maxAvailW / this.basePanelW, maxAvailH / this.basePanelH, 1.0),
      0.46,
      1.0,
    );
    const centerY = isLowHeight ? height * 0.41 : height * 0.43;
    this.root.setPosition(width / 2, centerY);
    this.root.setScale(uiScale);
  }

  public hide(): void {
    this.clearTimersAndAura();
    this.activeContext = null;
    this.localCoinPick = null;
    this.localRpsPick = null;
    this.lastAnimatedTieCount = 0;
    this.root.setVisible(false);
  }

  public destroy(): void {
    this.clearTimersAndAura();
    this.root.destroy();
  }

  private stageCallbacks(): StageBuildCallbacks {
    return {
      registerFaceUpCardSprite: (pid, img) => this.cardImagesByPlayer.set(pid, img),
      setWinnerAura: (aura) => {
        if (this.winnerRayAura) this.winnerRayAura.destroy();
        this.winnerRayAura = aura;
      },
      playClickSound: () => {
        this.scene.game?.events?.emit("playSound", "UI_CLICK");
      },
    };
  }

  private renderPickingStage(): void {
    if (!this.activeContext) return;
    this.clearTimersAndAura();
    this.visualStage.removeAll(true);
    this.actionsContainer.removeAll(true);
    this.cardImagesByPlayer.clear();
    this.subHintText.setText(UI_STRINGS.FIRST_PLAYER.HAND_INSPECT_HINT);

    const { roll, mySessionId, opponentSessionId, opponentName, skipAnimation } =
      this.activeContext;

    if (roll.method === FIRST_PLAYER_METHODS.RARITY_DRAW) {
      const picked = roll.rarityDraw?.pickedSlotsByPlayer || {};
      const canPick =
        !this.pickSubmitted &&
        roll.rarityDraw?.activePickerId === mySessionId &&
        picked[mySessionId] === undefined;

      this.statusText.setText(
        canPick
          ? UI_STRINGS.FIRST_PLAYER.RARITY_PICK_YOUR_CARD
          : UI_STRINGS.FIRST_PLAYER.RARITY_WAIT_OPPONENT_CARD(opponentName),
      );
      this.statusText.setColor(canPick ? "#ffe57f" : "#efe3ce");

      buildRarityPickingStage(
        this.scene,
        this.visualStage,
        roll,
        mySessionId,
        opponentSessionId,
        opponentName,
        canPick,
        (slotIndex) => {
          if (this.pickSubmitted || !this.activeContext) return;
          this.pickSubmitted = true;
          this.activeContext.onPickRaritySlot(slotIndex);
        },
        this.stageCallbacks(),
      );
      return;
    }

    if (roll.method === FIRST_PLAYER_METHODS.COIN) {
      const assigned = roll.coin?.assignedFaces?.[mySessionId] || this.localCoinPick;
      const canPick = !this.pickSubmitted && !assigned;
      this.statusText.setText(UI_STRINGS.FIRST_PLAYER.COIN_PICK_PROMPT);
      this.statusText.setColor("#ffe57f");

      buildCoinPickingStage(
        this.scene,
        this.visualStage,
        canPick,
        assigned || null,
        (face) => {
          if (this.pickSubmitted || !this.activeContext) return;
          this.pickSubmitted = true;
          this.localCoinPick = face;
          this.activeContext.onPickCoinFace(face);
        },
        this.stageCallbacks(),
      );
      return;
    }

    if (roll.method === FIRST_PLAYER_METHODS.RPS) {
      const rpsPick = roll.rpsPicking || { lockedPlayerIds: [], tieCount: 0 };
      const iLocked = rpsPick.lockedPlayerIds.includes(mySessionId);
      const oppLocked = rpsPick.lockedPlayerIds.includes(opponentSessionId);
      if (!iLocked) {
        this.localRpsPick = null;
      }

      if (
        !iLocked &&
        !oppLocked &&
        rpsPick.tieCount > this.lastAnimatedTieCount &&
        rpsPick.lastTieThrow
      ) {
        this.lastAnimatedTieCount = rpsPick.tieCount;
        if (!skipAnimation) {
          this.isAnimating = true;
          this.statusText.setText(UI_STRINGS.FIRST_PLAYER.RPS_TIE_PROMPT);
          this.statusText.setColor("#fbbf24");
          buildRpsClashStage(
            this.scene,
            this.visualStage,
            rpsPick.lastTieThrow,
            rpsPick.lastTieThrow,
            opponentName,
            "tie",
            true,
            this.stageCallbacks(),
          );
          this.settleCall = this.scene.time.delayedCall(RPS_TIE_SHOW_MS, () => {
            this.isAnimating = false;
            this.renderPickingStage();
          });
          return;
        }
      }

      const canPick = !this.pickSubmitted && !iLocked;
      if (iLocked) {
        this.statusText.setText(
          UI_STRINGS.FIRST_PLAYER.RPS_LOCKED_WAITING(opponentName),
        );
        this.statusText.setColor("#efe3ce");
      } else if (rpsPick.tieCount > 0 && rpsPick.lastTieThrow) {
        const lbl = UI_STRINGS.FIRST_PLAYER.RPS_LABELS[rpsPick.lastTieThrow];
        this.statusText.setText(UI_STRINGS.FIRST_PLAYER.RPS_TIE_DETAIL(lbl));
        this.statusText.setColor("#fbbf24");
      } else if (oppLocked) {
        this.statusText.setText(
          UI_STRINGS.FIRST_PLAYER.RPS_OPPONENT_READY(opponentName),
        );
        this.statusText.setColor("#ffe57f");
      } else {
        this.statusText.setText(UI_STRINGS.FIRST_PLAYER.RPS_PICK_PROMPT);
        this.statusText.setColor("#ffe57f");
      }

      buildRpsPickingStage(
        this.scene,
        this.visualStage,
        canPick,
        this.localRpsPick,
        (rpsThrow) => {
          if (this.pickSubmitted || !this.activeContext) return;
          this.pickSubmitted = true;
          this.localRpsPick = rpsThrow;
          this.renderPickingStage();
          this.activeContext.onPickRpsThrow(rpsThrow);
        },
        this.stageCallbacks(),
      );
    }
  }

  private startResolveAnimation(): void {
    if (!this.activeContext) return;
    this.isAnimating = true;
    this.visualStage.removeAll(true);
    this.actionsContainer.removeAll(true);
    this.cardImagesByPlayer.clear();
    this.statusText.setText("");
    this.subHintText.setText(UI_STRINGS.FIRST_PLAYER.ROLLING_HINT);

    const { roll, mySessionId, opponentSessionId, opponentName } = this.activeContext;
    const iWon = roll.winnerId === mySessionId;
    let durationMs = DICE_ANIM_MS;

    if (roll.method === FIRST_PLAYER_METHODS.RARITY_DRAW) {
      durationMs = RARITY_FLIP_MS;
      buildRarityResolvedStage(
        this.scene,
        this.visualStage,
        roll,
        mySessionId,
        opponentSessionId,
        opponentName,
        true,
        this.stageCallbacks(),
      );
    } else if (roll.method === FIRST_PLAYER_METHODS.COIN) {
      durationMs = COIN_ANIM_MS;
      buildCoinResolvedStage(
        this.scene,
        this.visualStage,
        roll,
        mySessionId,
        opponentSessionId,
        opponentName,
        true,
        this.stageCallbacks(),
      );
    } else if (roll.method === FIRST_PLAYER_METHODS.RPS && roll.rps) {
      durationMs = RPS_REVEAL_MS;
      const myThrow = roll.rps[mySessionId] || "rock";
      const oppThrow = roll.rps[opponentSessionId] || "scissors";
      buildRpsClashStage(
        this.scene,
        this.visualStage,
        myThrow,
        oppThrow,
        opponentName,
        iWon ? "me" : "opp",
        true,
        this.stageCallbacks(),
      );
    } else {
      const myDie = roll.dice?.[mySessionId] || (iWon ? 6 : 2);
      const oppDie = roll.dice?.[opponentSessionId] || (iWon ? 2 : 6);
      this.animTimer = buildDiceShowdownStage(
        this.scene,
        this.visualStage,
        myDie,
        oppDie,
        opponentName,
        iWon,
        true,
        this.stageCallbacks(),
      );
    }

    this.settleCall = this.scene.time.delayedCall(durationMs, () => {
      this.renderSettledResult();
    });
  }

  public skipCurrentAnimation(): void {
    if (!this.isAnimating || !this.activeContext) return;
    if (this.activeContext.roll.stage === "picking") {
      this.renderPickingStage();
    } else {
      this.renderSettledResult();
    }
  }

  private renderSettledResult(): void {
    if (!this.activeContext) return;
    this.clearTimersAndAura();
    this.visualStage.removeAll(true);
    this.actionsContainer.removeAll(true);
    this.cardImagesByPlayer.clear();

    const { roll, mySessionId, opponentSessionId, opponentName, isBotMatch } =
      this.activeContext;
    const iWon = roll.winnerId === mySessionId;

    if (roll.method === FIRST_PLAYER_METHODS.RARITY_DRAW) {
      buildRarityResolvedStage(
        this.scene,
        this.visualStage,
        roll,
        mySessionId,
        opponentSessionId,
        opponentName,
        false,
        this.stageCallbacks(),
      );
    } else if (roll.method === FIRST_PLAYER_METHODS.COIN) {
      buildCoinResolvedStage(
        this.scene,
        this.visualStage,
        roll,
        mySessionId,
        opponentSessionId,
        opponentName,
        false,
        this.stageCallbacks(),
      );
    } else if (roll.method === FIRST_PLAYER_METHODS.RPS && roll.rps) {
      const myThrow = roll.rps[mySessionId] || "rock";
      const oppThrow = roll.rps[opponentSessionId] || "scissors";
      buildRpsClashStage(
        this.scene,
        this.visualStage,
        myThrow,
        oppThrow,
        opponentName,
        iWon ? "me" : "opp",
        false,
        this.stageCallbacks(),
      );
    } else {
      const myDie = roll.dice?.[mySessionId] || (iWon ? 6 : 2);
      const oppDie = roll.dice?.[opponentSessionId] || (iWon ? 2 : 6);
      buildDiceShowdownStage(
        this.scene,
        this.visualStage,
        myDie,
        oppDie,
        opponentName,
        iWon,
        false,
        this.stageCallbacks(),
      );
    }

    this.subHintText.setText(UI_STRINGS.FIRST_PLAYER.HAND_INSPECT_HINT);

    if (iWon) {
      this.statusText.setText(UI_STRINGS.FIRST_PLAYER.HUMAN_WON_PROMPT);
      this.statusText.setColor("#ffe57f");
      const btnFirst = this.createActionButton(
        -108,
        0,
        192,
        44,
        UI_STRINGS.FIRST_PLAYER.BTN_GO_FIRST,
        0x166534,
        0x15803d,
        () => this.submitChoice("first"),
      );
      const btnSecond = this.createActionButton(
        108,
        0,
        192,
        44,
        UI_STRINGS.FIRST_PLAYER.BTN_GO_SECOND,
        0x2b1d12,
        0x3e2a19,
        () => this.submitChoice("second"),
      );
      this.actionsContainer.add([btnFirst, btnSecond]);
    } else if (isBotMatch) {
      const botGoesFirst = (roll.botAutoChoice || "first") === "first";
      this.statusText.setText(
        UI_STRINGS.FIRST_PLAYER.BOT_WON_PROMPT(opponentName, botGoesFirst),
      );
      this.statusText.setColor("#fffbeb");
      const btnContinue = this.createActionButton(
        0,
        0,
        200,
        44,
        UI_STRINGS.FIRST_PLAYER.BTN_CONTINUE,
        0x2b1d12,
        0x3e2a19,
        () => this.confirmBotChoice(),
      );
      this.actionsContainer.add(btnContinue);
      this.botConfirmCall = this.scene.time.delayedCall(BOT_AUTO_CONFIRM_MS, () => {
        this.confirmBotChoice();
      });
    } else {
      this.statusText.setText(
        UI_STRINGS.FIRST_PLAYER.OPPONENT_WON_WAITING(opponentName),
      );
      this.statusText.setColor("#efe3ce");
    }
  }

  private drawPanelChrome(): void {
    const w = this.basePanelW;
    const h = this.basePanelH;
    this.panelBg.clear();
    this.panelBg.fillStyle(0x000000, 0.62);
    this.panelBg.fillRoundedRect(-w / 2 + 5, -h / 2 + 7, w, h, 16);
    this.panelBg.fillStyle(PANEL_BG, 0.96);
    this.panelBg.fillRoundedRect(-w / 2, -h / 2, w, h, 16);
    this.panelBg.lineStyle(2.4, COLISEUM_GOLD, 0.98);
    this.panelBg.strokeRoundedRect(-w / 2, -h / 2, w, h, 16);
    this.panelBg.lineStyle(1.1, COLISEUM_BRONZE, 0.58);
    this.panelBg.strokeRoundedRect(-w / 2 + 6, -h / 2 + 6, w - 12, h - 12, 12);
    this.panelHitZone.setSize(w, h);
  }

  private createActionButton(
    x: number,
    y: number,
    w: number,
    h: number,
    label: string,
    fillColor: number,
    hoverColor: number,
    onClick: () => void,
  ): Phaser.GameObjects.Container {
    const resolution = ViewportManager.getTextResolution();
    const btn = this.scene.add.container(x, y);
    const bg = this.scene.add.graphics();
    const draw = (fill: number, stroke: number) => {
      bg.clear();
      bg.fillStyle(0x000000, 0.45);
      bg.fillRoundedRect(-w / 2 + 2, -h / 2 + 3, w, h, 9);
      bg.fillStyle(fill, 1);
      bg.fillRoundedRect(-w / 2, -h / 2, w, h, 9);
      bg.lineStyle(2, stroke, 0.98);
      bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 9);
    };
    draw(fillColor, COLISEUM_GOLD);

    const txt = this.scene.add
      .text(0, 0, label, {
        fontFamily: FONT_FAMILY,
        fontSize: "17px",
        fontStyle: "bold",
        color: "#fffbeb",
        stroke: "#090502",
        strokeThickness: 2.5,
        resolution,
      })
      .setOrigin(0.5);

    btn.add([bg, txt]);
    btn.setSize(w, h).setInteractive({ useHandCursor: true });
    btn.on("pointerover", () => draw(hoverColor, 0xffe066));
    btn.on("pointerout", () => draw(fillColor, COLISEUM_GOLD));
    btn.on("pointerdown", () => {
      this.scene.game?.events?.emit("playSound", "UI_CLICK");
      onClick();
    });
    return btn;
  }

  private submitChoice(choice: "first" | "second"): void {
    if (this.choiceSubmitted || !this.activeContext) return;
    this.choiceSubmitted = true;
    this.activeContext.onChoose(choice);
  }

  private confirmBotChoice(): void {
    if (this.choiceSubmitted || !this.activeContext) return;
    this.choiceSubmitted = true;
    this.activeContext.onConfirmBotChoice();
  }

  private clearTimersAndAura(): void {
    if (this.animTimer) {
      this.animTimer.remove(false);
      this.animTimer = null;
    }
    if (this.settleCall) {
      this.settleCall.remove(false);
      this.settleCall = null;
    }
    if (this.botConfirmCall) {
      this.botConfirmCall.remove(false);
      this.botConfirmCall = null;
    }
    if (this.winnerRayAura) {
      this.winnerRayAura.destroy();
      this.winnerRayAura = null;
    }
    this.isAnimating = false;
  }
}
