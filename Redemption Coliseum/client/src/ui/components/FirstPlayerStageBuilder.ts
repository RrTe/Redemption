// client/src/ui/components/FirstPlayerStageBuilder.ts
import Phaser from "phaser";
import type {
  FirstPlayerRarityCardInfo,
  FirstPlayerRollPayload,
} from "../../../../shared/messages";
import { UI_STRINGS } from "../../constants/uiStrings";
import { ViewportManager } from "../managers/ViewportManager";
import {
  createGoldRayBurstLayers,
  type GoldRayBurstController,
} from "../utils/GoldRayBurstHelper";
import {
  ANTIQUE_COIN_GOLD_TINT,
  createAntiqueGoldCoinNode,
  createRpsSymbolNode,
  getProcedural3dDieKey,
  resolveColiseumCardBackKey,
} from "./FirstPlayerProceduralAssets";

const FONT_FAMILY = "'Segoe UI', 'Trebuchet MS', Arial, sans-serif";
const SLOT_FILL = 0x22170e;
const SLOT_HOVER_FILL = 0x312113;
const GOLD_BORDER = 0xd4af37;
const GOLD_BRIGHT = 0xffe066;
const BRONZE_MUTED = 0x8c6d3f;

const RARITY_STYLES: Record<
  FirstPlayerRarityCardInfo["rarityKey"],
  { bg: number; border: number; text: string }
> = {
  common: { bg: 0x26211c, border: 0xcbd5e1, text: "#f8fafc" },
  uncommon: { bg: 0x064e3b, border: 0x34d399, text: "#a7f3d0" },
  rare: { bg: 0x1e3a8a, border: 0x60a5fa, text: "#bfdbfe" },
  ultra_rare: { bg: 0x451a03, border: 0xffd700, text: "#fef08a" },
};

export interface StageBuildCallbacks {
  registerFaceUpCardSprite: (playerId: string, img: Phaser.GameObjects.Image) => void;
  setWinnerAura: (aura: GoldRayBurstController) => void;
  playClickSound: () => void;
}

/**
 * Renders the 4 interactive face-down Coliseum cardbacks for Rarity Draw (`stage: "picking"`).
 */
export function buildRarityPickingStage(
  scene: Phaser.Scene,
  stage: Phaser.GameObjects.Container,
  roll: FirstPlayerRollPayload,
  mySessionId: string,
  opponentSessionId: string,
  opponentName: string,
  canPick: boolean,
  onPickSlot: (slotIndex: number) => void,
  cb: StageBuildCallbacks,
): void {
  const resolution = ViewportManager.getTextResolution();
  const backKey = resolveColiseumCardBackKey(scene);
  const pickedMap = roll.rarityDraw?.pickedSlotsByPlayer || {};
  const mySlot = pickedMap[mySessionId];
  const oppSlot = pickedMap[opponentSessionId];

  const hintTxt = scene.add
    .text(0, -104, UI_STRINGS.FIRST_PLAYER.MINI_PILE_HINT, {
      fontFamily: FONT_FAMILY,
      fontSize: "14px",
      fontStyle: "bold",
      color: "#e7d6b9",
      stroke: "#090502",
      strokeThickness: 2,
      resolution,
    })
    .setOrigin(0.5);
  stage.add(hintTxt);

  const cardW = 96;
  const cardH = 134;
  const gap = 24;
  const totalW = 4 * cardW + 3 * gap;
  const startX = -totalW / 2 + cardW / 2;

  for (let idx = 0; idx < 4; idx++) {
    const cx = startX + idx * (cardW + gap);
    const isMine = mySlot === idx;
    const isOpp = oppSlot === idx;
    const isTaken = isMine || isOpp;
    const baseY = isMine ? -8 : isOpp ? -4 : 4;

    const slot = scene.add.container(cx, baseY);
    const shadow = scene.add.graphics();
    shadow.fillStyle(0x000000, 0.5);
    shadow.fillRoundedRect(-cardW / 2 + 3, -cardH / 2 + 5, cardW, cardH, 7);

    const cardImg = scene.add.image(0, 0, backKey).setDisplaySize(cardW, cardH);
    const frame = scene.add.graphics();
    const drawFrame = (color: number, width: number) => {
      frame.clear();
      frame.lineStyle(width, color, 0.98);
      frame.strokeRoundedRect(-cardW / 2 - 1, -cardH / 2 - 1, cardW + 2, cardH + 2, 6);
    };
    drawFrame(
      isMine ? 0xffd700 : isOpp ? 0xe2e8f0 : GOLD_BORDER,
      isMine ? 3 : isOpp ? 2.4 : 1.8,
    );

    const captionStr = isMine
      ? UI_STRINGS.FIRST_PLAYER.YOU_LABEL
      : isOpp
        ? opponentName
        : UI_STRINGS.FIRST_PLAYER.RARITY_CARD_SLOT(idx + 1);
    const captionColor = isMine ? "#ffe57f" : isOpp ? "#e2e8f0" : "#efe3ce";
    const caption = scene.add
      .text(0, cardH / 2 + 16, captionStr, {
        fontFamily: FONT_FAMILY,
        fontSize: "15px",
        fontStyle: "bold",
        color: captionColor,
        stroke: "#090502",
        strokeThickness: 2.5,
        resolution,
      })
      .setOrigin(0.5);
    if (caption.width > cardW + 16) {
      caption.setScale((cardW + 16) / caption.width);
    }

    slot.add([shadow, cardImg, frame, caption]);

    if (canPick && !isTaken) {
      const hit = scene.add
        .rectangle(0, 0, cardW + 8, cardH + 10, 0x000000, 0)
        .setInteractive({ useHandCursor: true });
      hit.on("pointerover", () => {
        drawFrame(GOLD_BRIGHT, 3);
        scene.tweens.add({
          targets: slot,
          y: -8,
          scale: 1.05,
          duration: 130,
          ease: "Sine.easeOut",
        });
      });
      hit.on("pointerout", () => {
        drawFrame(GOLD_BORDER, 1.8);
        scene.tweens.add({
          targets: slot,
          y: baseY,
          scale: 1,
          duration: 130,
          ease: "Sine.easeOut",
        });
      });
      hit.on("pointerdown", () => {
        cb.playClickSound();
        onPickSlot(idx);
      });
      slot.add(hit);
    } else if (!isTaken) {
      cardImg.setAlpha(0.75);
    }

    stage.add(slot);
  }
}

/**
 * Renders the 2 chosen Rarity Draw cards (`stage: "resolved"`), either animating a 3D flip
 * from the Coliseum cardback or showing the settled result immediately.
 */
export function buildRarityResolvedStage(
  scene: Phaser.Scene,
  stage: Phaser.GameObjects.Container,
  roll: FirstPlayerRollPayload,
  mySessionId: string,
  opponentSessionId: string,
  opponentName: string,
  animateFlip: boolean,
  cb: StageBuildCallbacks,
): void {
  const resolution = ViewportManager.getTextResolution();
  const iWon = roll.winnerId === mySessionId;
  const myCard = roll.rarityDraw?.drawnByPlayer?.[mySessionId];
  const oppCard = roll.rarityDraw?.drawnByPlayer?.[opponentSessionId];

  const leftNode = createRarityRevealCard(
    scene,
    -148,
    UI_STRINGS.FIRST_PLAYER.YOU_LABEL,
    mySessionId,
    myCard,
    iWon,
    animateFlip,
    cb,
  );
  const rightNode = createRarityRevealCard(
    scene,
    148,
    opponentName,
    opponentSessionId,
    oppCard,
    !iWon,
    animateFlip,
    cb,
  );
  const vsTxt = scene.add
    .text(0, -4, UI_STRINGS.FIRST_PLAYER.VS_LABEL, {
      fontFamily: FONT_FAMILY,
      fontSize: "22px",
      fontStyle: "bold",
      color: "#ffe57f",
      stroke: "#090502",
      strokeThickness: 3,
      resolution,
    })
    .setOrigin(0.5);

  if (iWon) {
    stage.add([rightNode, vsTxt, leftNode]);
  } else {
    stage.add([leftNode, vsTxt, rightNode]);
  }
}

function createRarityRevealCard(
  scene: Phaser.Scene,
  x: number,
  ownerLabel: string,
  playerId: string,
  cardInfo: FirstPlayerRarityCardInfo | undefined,
  isWinner: boolean,
  animateFlip: boolean,
  cb: StageBuildCallbacks,
): Phaser.GameObjects.Container {
  const resolution = ViewportManager.getTextResolution();
  const cardW = 104;
  const cardH = 146;
  const targetScale = isWinner ? 1.08 : 0.95;
  const liftY = isWinner ? -6 : 4;
  const backKey = resolveColiseumCardBackKey(scene);
  const faceKey =
    cardInfo?.imageFile && scene.textures?.exists(`card-${cardInfo.imageFile}`)
      ? `card-${cardInfo.imageFile}`
      : backKey;

  const slot = scene.add.container(x, liftY);
  let aura: GoldRayBurstController | null = null;
  if (isWinner) {
    aura = createGoldRayBurstLayers(scene, slot, cardW * 1.42);
    cb.setWinnerAura(aura);
    if (!animateFlip) {
      aura.activate(true);
    }
  }

  const cardFrame = scene.add.container(0, 0);
  const cardImg = scene.add
    .image(0, 0, animateFlip ? backKey : faceKey)
    .setDisplaySize(cardW, cardH);
  if (!animateFlip) {
    if (!isWinner) cardImg.setAlpha(0.86);
    if (playerId) cb.registerFaceUpCardSprite(playerId, cardImg);
  }

  const border = scene.add.graphics();
  const drawBorder = (winnerHighlight: boolean) => {
    border.clear();
    border.lineStyle(
      winnerHighlight ? 2.8 : 1.8,
      winnerHighlight ? 0xffd700 : BRONZE_MUTED,
      1,
    );
    border.strokeRoundedRect(-cardW / 2 - 1, -cardH / 2 - 1, cardW + 2, cardH + 2, 6);
  };
  drawBorder(!animateFlip && isWinner);
  cardFrame.add([cardImg, border]);

  const ownerTxt = scene.add
    .text(0, -cardH * targetScale * 0.5 - 16, ownerLabel, {
      fontFamily: FONT_FAMILY,
      fontSize: "16px",
      fontStyle: "bold",
      color: isWinner ? "#ffe57f" : "#efe3ce",
      stroke: "#090502",
      strokeThickness: 2.5,
      resolution,
    })
    .setOrigin(0.5);

  const rarityKey = cardInfo?.rarityKey || "common";
  const rStyle = RARITY_STYLES[rarityKey] || RARITY_STYLES.common;
  const badgeLabel = UI_STRINGS.FIRST_PLAYER.RARITY_BADGES[rarityKey];
  const pillW = 128;
  const pillH = 26;
  const pillY = cardH * targetScale * 0.5 + 17;
  const pillNode = scene.add.container(0, pillY);
  const pillBg = scene.add.graphics();
  pillBg.fillStyle(rStyle.bg, 0.97);
  pillBg.fillRoundedRect(-pillW / 2, -pillH / 2, pillW, pillH, 7);
  pillBg.lineStyle(1.8, rStyle.border, 0.98);
  pillBg.strokeRoundedRect(-pillW / 2, -pillH / 2, pillW, pillH, 7);
  const pillTxt = scene.add
    .text(0, 0, badgeLabel, {
      fontFamily: FONT_FAMILY,
      fontSize: "13px",
      fontStyle: "bold",
      color: rStyle.text,
      stroke: "#090502",
      strokeThickness: 2,
      resolution,
    })
    .setOrigin(0.5);
  pillNode.add([pillBg, pillTxt]);

  if (animateFlip) {
    pillNode.setAlpha(0);
    cardFrame.setScale(0.96, 0.96);
    scene.tweens.add({
      targets: cardFrame,
      scaleX: 0,
      duration: 240,
      delay: 140,
      ease: "Cubic.easeIn",
      onComplete: () => {
        if (!cardImg.scene) return;
        const resolvedFaceKey =
          cardInfo?.imageFile && scene.textures?.exists(`card-${cardInfo.imageFile}`)
            ? `card-${cardInfo.imageFile}`
            : backKey;
        cardImg.setTexture(resolvedFaceKey).setDisplaySize(cardW, cardH);
        if (!isWinner) cardImg.setAlpha(0.86);
        if (playerId) cb.registerFaceUpCardSprite(playerId, cardImg);
        drawBorder(isWinner);
        if (aura) aura.activate(false);
        scene.tweens.add({
          targets: cardFrame,
          scaleX: targetScale,
          scaleY: targetScale,
          duration: 280,
          ease: "Back.easeOut",
        });
        scene.tweens.add({
          targets: pillNode,
          alpha: 1,
          duration: 220,
        });
      },
    });
  } else {
    cardFrame.setScale(targetScale);
  }

  slot.add([cardFrame, ownerTxt, pillNode]);
  return slot;
}

/**
 * Renders the interactive "Heads" / "Tails" coin-side selection cards (`stage: "picking"`).
 */
export function buildCoinPickingStage(
  scene: Phaser.Scene,
  stage: Phaser.GameObjects.Container,
  canPick: boolean,
  selectedFace: "heads" | "tails" | null,
  onPickFace: (face: "heads" | "tails") => void,
  cb: StageBuildCallbacks,
): void {
  const faces: Array<{ face: "heads" | "tails"; x: number; label: string }> = [
    { face: "heads", x: -124, label: UI_STRINGS.FIRST_PLAYER.COIN_HEADS },
    { face: "tails", x: 124, label: UI_STRINGS.FIRST_PLAYER.COIN_TAILS },
  ];

  for (const item of faces) {
    const isChosen = selectedFace === item.face;
    const coinVisual = createAntiqueGoldCoinNode(scene, item.face, 82);
    const card = buildChoiceCard(
      scene,
      item.x,
      0,
      184,
      146,
      coinVisual.container,
      item.label,
      canPick,
      isChosen,
      () => {
        cb.playClickSound();
        onPickFace(item.face);
      },
    );
    stage.add(card);
  }
}

/**
 * Renders the 3D antique gold coin flip or settled coin result (`stage: "resolved"`).
 */
export function buildCoinResolvedStage(
  scene: Phaser.Scene,
  stage: Phaser.GameObjects.Container,
  roll: FirstPlayerRollPayload,
  mySessionId: string,
  opponentSessionId: string,
  opponentName: string,
  animateFlip: boolean,
  cb: StageBuildCallbacks,
): void {
  const resolution = ViewportManager.getTextResolution();
  const iWon = roll.winnerId === mySessionId;
  const myFaceKey = roll.coin?.assignedFaces?.[mySessionId] === "tails" ? "tails" : "heads";
  const oppFaceKey =
    roll.coin?.assignedFaces?.[opponentSessionId] === "tails" ? "tails" : "heads";
  const resultFace: "heads" | "tails" =
    roll.coin?.resultFace === "tails" ? "tails" : "heads";

  const myCallBadge = createPlayerCallBadge(
    scene,
    -178,
    0,
    UI_STRINGS.FIRST_PLAYER.YOU_LABEL,
    myFaceKey === "tails"
      ? UI_STRINGS.FIRST_PLAYER.COIN_TAILS
      : UI_STRINGS.FIRST_PLAYER.COIN_HEADS,
    !animateFlip && iWon,
  );
  const oppCallBadge = createPlayerCallBadge(
    scene,
    178,
    0,
    opponentName,
    oppFaceKey === "tails"
      ? UI_STRINGS.FIRST_PLAYER.COIN_TAILS
      : UI_STRINGS.FIRST_PLAYER.COIN_HEADS,
    !animateFlip && !iWon,
  );

  const centerSlot = scene.add.container(0, -8);
  if (!animateFlip) {
    const aura = createGoldRayBurstLayers(scene, centerSlot, 134);
    cb.setWinnerAura(aura);
    aura.activate(true);
  }

  const initialFace = animateFlip ? "heads" : resultFace;
  const { container: coinNode, coinSprite } = createAntiqueGoldCoinNode(
    scene,
    initialFace,
    106,
  );
  centerSlot.add(coinNode);

  const landedTxt = scene.add
    .text(
      0,
      68,
      resultFace === "tails"
        ? UI_STRINGS.FIRST_PLAYER.COIN_TAILS
        : UI_STRINGS.FIRST_PLAYER.COIN_HEADS,
      {
        fontFamily: FONT_FAMILY,
        fontSize: "18px",
        fontStyle: "bold",
        color: "#ffe57f",
        stroke: "#090502",
        strokeThickness: 3,
        resolution,
      },
    )
    .setOrigin(0.5);
  if (animateFlip) landedTxt.setAlpha(0);
  centerSlot.add(landedTxt);

  stage.add([myCallBadge, oppCallBadge, centerSlot]);

  if (animateFlip && coinSprite) {
    const totalHalfTurns = 6;
    let turnIdx = 0;
    let shownFace: "heads" | "tails" = "heads";

    scene.tweens.add({
      targets: coinNode,
      y: -36,
      duration: 620,
      yoyo: true,
      ease: "Sine.easeOut",
    });

    const runFlipHalf = () => {
      if (!coinSprite.scene) return;
      turnIdx++;
      const isFinalHalf = turnIdx >= totalHalfTurns;
      scene.tweens.add({
        targets: coinNode,
        scaleX: 0.04,
        duration: 100,
        ease: "Sine.easeIn",
        onComplete: () => {
          if (!coinSprite.scene) return;
          shownFace = isFinalHalf
            ? resultFace
            : shownFace === "heads"
              ? "tails"
              : "heads";
          const nextTex = shownFace === "tails" ? "coin_tails" : "coin_heads";
          if (scene.textures?.exists(nextTex)) {
            coinSprite
              .setTexture(nextTex)
              .setDisplaySize(106, 106)
              .setTint(ANTIQUE_COIN_GOLD_TINT);
          }
          scene.tweens.add({
            targets: coinNode,
            scaleX: 1,
            duration: 105,
            ease: isFinalHalf ? "Back.easeOut" : "Sine.easeOut",
            onComplete: () => {
              if (!isFinalHalf) {
                runFlipHalf();
              } else if (landedTxt.scene) {
                landedTxt.setAlpha(1);
              }
            },
          });
        },
      });
    };
    runFlipHalf();
  }
}

/**
 * Renders the 3 interactive Rock / Paper / Scissors cards (`stage: "picking"`).
 */
export function buildRpsPickingStage(
  scene: Phaser.Scene,
  stage: Phaser.GameObjects.Container,
  canPick: boolean,
  lockedThrow: "rock" | "paper" | "scissors" | null,
  onPickThrow: (rpsThrow: "rock" | "paper" | "scissors") => void,
  cb: StageBuildCallbacks,
): void {
  const options: Array<{
    key: "rock" | "paper" | "scissors";
    x: number;
    label: string;
  }> = [
    { key: "rock", x: -172, label: UI_STRINGS.FIRST_PLAYER.RPS_LABELS.rock },
    { key: "paper", x: 0, label: UI_STRINGS.FIRST_PLAYER.RPS_LABELS.paper },
    { key: "scissors", x: 172, label: UI_STRINGS.FIRST_PLAYER.RPS_LABELS.scissors },
  ];

  for (const opt of options) {
    const isChosen = lockedThrow === opt.key;
    const symbolNode = createRpsSymbolNode(scene, opt.key, 72);
    const card = buildChoiceCard(
      scene,
      opt.x,
      0,
      152,
      142,
      symbolNode,
      opt.label,
      canPick,
      isChosen,
      () => {
        cb.playClickSound();
        onPickThrow(opt.key);
      },
    );
    if (lockedThrow && !isChosen) {
      card.setAlpha(0.5);
    }
    stage.add(card);
  }
}

/**
 * Renders either a simultaneous RPS tie reveal (`isTie = true`) or the decisive RPS reveal.
 */
export function buildRpsClashStage(
  scene: Phaser.Scene,
  stage: Phaser.GameObjects.Container,
  myThrow: "rock" | "paper" | "scissors",
  oppThrow: "rock" | "paper" | "scissors",
  opponentName: string,
  winnerSide: "me" | "opp" | "tie",
  animateReveal: boolean,
  cb: StageBuildCallbacks,
): void {
  const resolution = ViewportManager.getTextResolution();
  const left = createShowdownBox(
    scene,
    -144,
    UI_STRINGS.FIRST_PLAYER.YOU_LABEL,
    createRpsSymbolNode(scene, myThrow, 78),
    UI_STRINGS.FIRST_PLAYER.RPS_LABELS[myThrow],
    winnerSide === "me",
    animateReveal,
    cb,
  );
  const right = createShowdownBox(
    scene,
    144,
    opponentName,
    createRpsSymbolNode(scene, oppThrow, 78),
    UI_STRINGS.FIRST_PLAYER.RPS_LABELS[oppThrow],
    winnerSide === "opp",
    animateReveal,
    cb,
  );
  const vsTxt = scene.add
    .text(0, 0, UI_STRINGS.FIRST_PLAYER.VS_LABEL, {
      fontFamily: FONT_FAMILY,
      fontSize: "22px",
      fontStyle: "bold",
      color: winnerSide === "tie" ? "#fbbf24" : "#ffe57f",
      stroke: "#090502",
      strokeThickness: 3,
      resolution,
    })
    .setOrigin(0.5);

  if (winnerSide === "me") {
    stage.add([right, vsTxt, left]);
  } else {
    stage.add([left, vsTxt, right]);
  }
}

/**
 * Renders the 3D dice roll & bounce animation or settled 3D dice showdown.
 */
export function buildDiceShowdownStage(
  scene: Phaser.Scene,
  stage: Phaser.GameObjects.Container,
  myDie: number,
  oppDie: number,
  opponentName: string,
  iWon: boolean,
  animateRoll: boolean,
  cb: StageBuildCallbacks,
): Phaser.Time.TimerEvent | null {
  const resolution = ViewportManager.getTextResolution();
  const myDieSprite = scene.add
    .image(0, 0, getProcedural3dDieKey(scene, animateRoll ? 3 : myDie))
    .setDisplaySize(86, 86);
  const oppDieSprite = scene.add
    .image(0, 0, getProcedural3dDieKey(scene, animateRoll ? 5 : oppDie))
    .setDisplaySize(86, 86);

  const left = createShowdownBox(
    scene,
    -144,
    UI_STRINGS.FIRST_PLAYER.YOU_LABEL,
    myDieSprite,
    animateRoll ? "" : UI_STRINGS.FIRST_PLAYER.DICE_ROLLED_VALUE(myDie),
    !animateRoll && iWon,
    false,
    cb,
  );
  const right = createShowdownBox(
    scene,
    144,
    opponentName,
    oppDieSprite,
    animateRoll ? "" : UI_STRINGS.FIRST_PLAYER.DICE_ROLLED_VALUE(oppDie),
    !animateRoll && !iWon,
    false,
    cb,
  );
  const vsTxt = scene.add
    .text(0, 0, UI_STRINGS.FIRST_PLAYER.VS_LABEL, {
      fontFamily: FONT_FAMILY,
      fontSize: "22px",
      fontStyle: "bold",
      color: "#ffe57f",
      stroke: "#090502",
      strokeThickness: 3,
      resolution,
    })
    .setOrigin(0.5);

  if (iWon) {
    stage.add([right, vsTxt, left]);
  } else {
    stage.add([left, vsTxt, right]);
  }

  if (!animateRoll) {
    return null;
  }

  myDieSprite.setY(-34).setAngle(-140);
  oppDieSprite.setY(-34).setAngle(140);
  scene.tweens.add({
    targets: [myDieSprite, oppDieSprite],
    y: 0,
    angle: 0,
    duration: 1220,
    ease: "Bounce.easeOut",
  });

  let tick = 0;
  return scene.time.addEvent({
    delay: 110,
    loop: true,
    callback: () => {
      if (!myDieSprite.scene || !oppDieSprite.scene) return;
      tick++;
      const f1 = ((tick * 2) % 6) + 1;
      const f2 = ((tick * 5 + 1) % 6) + 1;
      myDieSprite.setTexture(getProcedural3dDieKey(scene, f1)).setDisplaySize(86, 86);
      oppDieSprite.setTexture(getProcedural3dDieKey(scene, f2)).setDisplaySize(86, 86);
    },
  });
}

function buildChoiceCard(
  scene: Phaser.Scene,
  x: number,
  y: number,
  w: number,
  h: number,
  visual: Phaser.GameObjects.GameObject,
  label: string,
  interactive: boolean,
  isSelected: boolean,
  onSelect: () => void,
): Phaser.GameObjects.Container {
  const resolution = ViewportManager.getTextResolution();
  const card = scene.add.container(x, y);
  const bg = scene.add.graphics();
  const draw = (fill: number, border: number, lineW: number) => {
    bg.clear();
    bg.fillStyle(0x000000, 0.48);
    bg.fillRoundedRect(-w / 2 + 3, -h / 2 + 4, w, h, 12);
    bg.fillStyle(fill, 0.96);
    bg.fillRoundedRect(-w / 2, -h / 2, w, h, 12);
    bg.lineStyle(lineW, border, 0.98);
    bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 12);
  };
  draw(
    isSelected ? SLOT_HOVER_FILL : SLOT_FILL,
    isSelected ? 0xffd700 : GOLD_BORDER,
    isSelected ? 2.8 : 1.8,
  );

  (visual as any).setPosition?.(0, -14);
  const lbl = scene.add
    .text(0, h / 2 - 22, label, {
      fontFamily: FONT_FAMILY,
      fontSize: "17px",
      fontStyle: "bold",
      color: isSelected ? "#ffe57f" : "#fffbeb",
      stroke: "#090502",
      strokeThickness: 2.5,
      resolution,
    })
    .setOrigin(0.5);

  card.add([bg, visual, lbl]);

  if (interactive) {
    const hit = scene.add
      .rectangle(0, 0, w, h, 0x000000, 0)
      .setInteractive({ useHandCursor: true });
    hit.on("pointerover", () => {
      draw(SLOT_HOVER_FILL, GOLD_BRIGHT, 2.8);
      scene.tweens.add({ targets: card, y: y - 5, scale: 1.04, duration: 120 });
    });
    hit.on("pointerout", () => {
      draw(SLOT_FILL, GOLD_BORDER, 1.8);
      scene.tweens.add({ targets: card, y, scale: 1, duration: 120 });
    });
    hit.on("pointerdown", onSelect);
    card.add(hit);
  }
  return card;
}

function createShowdownBox(
  scene: Phaser.Scene,
  x: number,
  ownerLabel: string,
  visual: Phaser.GameObjects.GameObject,
  caption: string,
  isWinner: boolean,
  popAnimate: boolean,
  cb: StageBuildCallbacks,
): Phaser.GameObjects.Container {
  const resolution = ViewportManager.getTextResolution();
  const boxW = 152;
  const boxH = 126;
  const node = scene.add.container(x, isWinner ? -4 : 2);

  if (isWinner) {
    const aura = createGoldRayBurstLayers(scene, node, boxW * 1.15);
    cb.setWinnerAura(aura);
    aura.activate(!popAnimate);
  }

  const bg = scene.add.graphics();
  bg.fillStyle(0x000000, 0.5);
  bg.fillRoundedRect(-boxW / 2 + 3, -boxH / 2 + 4, boxW, boxH, 12);
  bg.fillStyle(SLOT_FILL, 0.96);
  bg.fillRoundedRect(-boxW / 2, -boxH / 2, boxW, boxH, 12);
  bg.lineStyle(isWinner ? 2.8 : 1.6, isWinner ? 0xffd700 : BRONZE_MUTED, 0.98);
  bg.strokeRoundedRect(-boxW / 2, -boxH / 2, boxW, boxH, 12);

  const owner = scene.add
    .text(0, -boxH / 2 - 16, ownerLabel, {
      fontFamily: FONT_FAMILY,
      fontSize: "16px",
      fontStyle: "bold",
      color: isWinner ? "#ffe57f" : "#efe3ce",
      stroke: "#090502",
      strokeThickness: 2.5,
      resolution,
    })
    .setOrigin(0.5);

  (visual as any).setPosition?.(0, caption ? -10 : 0);
  node.add([bg, owner, visual]);

  if (caption) {
    const capTxt = scene.add
      .text(0, boxH / 2 - 19, caption, {
        fontFamily: FONT_FAMILY,
        fontSize: "16px",
        fontStyle: "bold",
        color: isWinner ? "#ffe57f" : "#e7d6b9",
        stroke: "#090502",
        strokeThickness: 2.5,
        resolution,
      })
      .setOrigin(0.5);
    node.add(capTxt);
  }

  const targetScale = isWinner ? 1.07 : 0.97;
  if (popAnimate) {
    node.setScale(0.72);
    scene.tweens.add({
      targets: node,
      scale: targetScale,
      duration: 320,
      ease: "Back.easeOut",
    });
  } else {
    node.setScale(targetScale);
  }

  return node;
}

function createPlayerCallBadge(
  scene: Phaser.Scene,
  x: number,
  y: number,
  playerName: string,
  faceLabel: string,
  isWinner: boolean,
): Phaser.GameObjects.Container {
  const resolution = ViewportManager.getTextResolution();
  const w = 148;
  const h = 72;
  const node = scene.add.container(x, y);
  const bg = scene.add.graphics();
  bg.fillStyle(0x000000, 0.45);
  bg.fillRoundedRect(-w / 2 + 2, -h / 2 + 3, w, h, 10);
  bg.fillStyle(SLOT_FILL, 0.95);
  bg.fillRoundedRect(-w / 2, -h / 2, w, h, 10);
  bg.lineStyle(isWinner ? 2.4 : 1.5, isWinner ? 0xffd700 : BRONZE_MUTED, 0.96);
  bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 10);

  const nameTxt = scene.add
    .text(0, -14, playerName, {
      fontFamily: FONT_FAMILY,
      fontSize: "14px",
      fontStyle: "bold",
      color: isWinner ? "#ffe57f" : "#e7d6b9",
      stroke: "#090502",
      strokeThickness: 2,
      resolution,
    })
    .setOrigin(0.5);
  if (nameTxt.width > w - 16) {
    nameTxt.setScale((w - 16) / nameTxt.width);
  }

  const callTxt = scene.add
    .text(0, 13, faceLabel, {
      fontFamily: FONT_FAMILY,
      fontSize: "17px",
      fontStyle: "bold",
      color: isWinner ? "#fef08a" : "#fffbeb",
      stroke: "#090502",
      strokeThickness: 2.5,
      resolution,
    })
    .setOrigin(0.5);

  node.add([bg, nameTxt, callTxt]);
  return node;
}
