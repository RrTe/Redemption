// client/src/ui/components/EndOfGamePanel.ts
import Phaser from "phaser";
import type { DeckMetadata } from "../../types/DeckMetadata";
import type { MatchSummaryEvaluation } from "../../managers/DeckStatsUpdater";
import { formatMatchClock } from "./MatchStatusHUD";
import { ViewportManager } from "../managers/ViewportManager";
import { AssetManager } from "../managers/AssetManager";
import { CardRepository } from "../../../../shared/CardRepository.js";
import { BRIGADE_COLORS, TROPHY_THRESHOLDS } from "../../config/BrigadeConfig";
import { DECK_VALIDATION_RULES } from "../../../../shared/deck-validation-rules.js";
import { UI_STRINGS } from "../../constants/uiStrings";

const PANEL_FILL = 0x160f0a;
const INNER_CARD_FILL = 0x22170e;
const COLISEUM_BRONZE_BORDER = 0x9a7842;
const COLISEUM_GOLD = 0xd4af37;

const OUTCOME_ACCENTS: Record<
  MatchSummaryEvaluation["outcomeKind"],
  { bg: number; border: number; text: string }
> = {
  win_full: { bg: 0x14532d, border: 0xffd700, text: "#fef08a" },
  win_partial: { bg: 0x1e3a2f, border: 0xd4af37, text: "#d9f99d" },
  loss_full: { bg: 0x45121b, border: 0xcbd5e1, text: "#fecdd3" },
  loss_partial: { bg: 0x331b24, border: 0xcbd5e1, text: "#e2e8f0" },
  tie: { bg: 0x423312, border: 0xfbbf24, text: "#fef08a" },
};

function resolveTierStyle(deck: DeckMetadata): {
  borderColor: number;
  fillColor: number;
} {
  const totalWins =
    Number(deck.stats?.wins?.full || 0) + Number(deck.stats?.wins?.partial || 0);
  if (totalWins >= TROPHY_THRESHOLDS.GOLD) {
    return { borderColor: 0xffd700, fillColor: 0x2d2106 };
  }
  if (totalWins >= TROPHY_THRESHOLDS.SILVER) {
    return { borderColor: 0xe2e8f0, fillColor: 0x1e2530 };
  }
  if (totalWins >= TROPHY_THRESHOLDS.BRONZE) {
    return { borderColor: 0xd98a3c, fillColor: 0x29180c };
  }
  return { borderColor: COLISEUM_BRONZE_BORDER, fillColor: 0x1a130d };
}

function resolveFormatShortCode(formatId?: string): string {
  if (!formatId) return "T1";
  const rule = (DECK_VALIDATION_RULES as any)?.formats?.[formatId];
  if (rule?.shortName) return String(rule.shortName).slice(0, 7);
  if (formatId.startsWith("type_")) {
    return `T${formatId.replace("type_", "")}`.slice(0, 7);
  }
  return String(rule?.displayName || formatId).slice(0, 7);
}

function resolveCardBackTextureKey(scene: Phaser.Scene): string {
  if (scene.textures?.exists("card-back")) return "card-back";
  if (scene.textures?.exists("cardback")) return "cardback";
  return "card-back";
}

/**
 * Builds the responsive Coliseum End-of-Game Summary Panel (and, exclusively when an
 * own Local Deck was played and updated, a compact read-only Phaser preview of that
 * Local Deck Tile showing its Tier frame, Champion medallion, brigades, and updated W/L/T).
 */
export class EndOfGamePanel {
  private scene: Phaser.Scene;
  public container: Phaser.GameObjects.Container;
  private summaryCard: Phaser.GameObjects.Container;
  private deckCard: Phaser.GameObjects.Container | null = null;
  private readonly cardW = 368;
  private readonly cardH = 264;
  private readonly colGap = 24;

  constructor(
    scene: Phaser.Scene,
    summary: MatchSummaryEvaluation,
    updatedDeck: DeckMetadata | null,
  ) {
    this.scene = scene;
    this.container = scene.add.container(0, 0);

    this.summaryCard = this.buildSummaryCard(summary);
    this.container.add(this.summaryCard);

    if (updatedDeck) {
      this.deckCard = this.buildReadOnlyLocalDeckTile(updatedDeck);
      this.container.add(this.deckCard);
    }
  }

  /**
   * Positions and scales the panel(s) cleanly between the top Title and bottom Back button
   * across Desktop, Tablet, and Mobile Landscape (`800x360`).
   */
  public layoutBetween(
    width: number,
    height: number,
    topClearY: number,
    bottomClearY: number,
  ): void {
    const hasDeckTile = Boolean(this.deckCard);
    const isStackPortrait = hasDeckTile && height > width && width < 700;

    let naturalW = this.cardW;
    let naturalH = this.cardH;

    if (hasDeckTile && this.deckCard) {
      if (isStackPortrait) {
        naturalW = this.cardW;
        naturalH = this.cardH * 2 + 16;
        this.summaryCard.setPosition(0, -(this.cardH / 2 + 8));
        this.deckCard.setPosition(0, this.cardH / 2 + 8);
      } else {
        naturalW = this.cardW * 2 + this.colGap;
        naturalH = this.cardH;
        const offset = this.cardW / 2 + this.colGap / 2;
        this.summaryCard.setPosition(-offset, 0);
        this.deckCard.setPosition(offset, 0);
      }
    } else {
      this.summaryCard.setPosition(0, 0);
    }

    const availH = Math.max(80, bottomClearY - topClearY);
    const availW = Math.max(220, width - 32);
    const uiScale = Phaser.Math.Clamp(
      Math.min(availW / naturalW, availH / naturalH, 1.0),
      0.46,
      1.0,
    );

    const midY = topClearY + availH / 2;
    this.container.setPosition(width / 2, midY);
    this.container.setScale(uiScale);
  }

  private buildSummaryCard(
    summary: MatchSummaryEvaluation,
  ): Phaser.GameObjects.Container {
    const resolution = ViewportManager.getTextResolution();
    const font = "'Segoe UI', 'Trebuchet MS', Arial, sans-serif";
    const w = this.cardW;
    const h = this.cardH;
    const card = this.scene.add.container(0, 0);

    const bg = this.scene.add.graphics();
    bg.fillStyle(0x000000, 0.58);
    bg.fillRoundedRect(-w / 2 + 4, -h / 2 + 5, w, h, 13);
    bg.fillStyle(PANEL_FILL, 0.95);
    bg.fillRoundedRect(-w / 2, -h / 2, w, h, 13);
    bg.lineStyle(2.2, COLISEUM_GOLD, 0.96);
    bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 13);
    bg.lineStyle(1, COLISEUM_BRONZE_BORDER, 0.55);
    bg.strokeRoundedRect(-w / 2 + 5, -h / 2 + 5, w - 10, h - 10, 10);
    card.add(bg);

    const header = this.scene.add
      .text(0, -h / 2 + 24, UI_STRINGS.GAME_OVER.PANEL_HEADER, {
        fontFamily: font,
        fontSize: "19px",
        fontStyle: "bold",
        color: "#ffe57f",
        stroke: "#090502",
        strokeThickness: 3,
        resolution,
      })
      .setOrigin(0.5)
      .setShadow(1, 2, "rgba(0,0,0,0.8)", 3);
    card.add(header);

    // Outcome classification badge (Full/Partial Victory, Full/Partial Defeat, Draw)
    const accent = OUTCOME_ACCENTS[summary.outcomeKind] || OUTCOME_ACCENTS.tie;
    const pillW = 196;
    const pillH = 29;
    const pillY = -h / 2 + 58;
    const pillGfx = this.scene.add.graphics();
    pillGfx.fillStyle(accent.bg, 0.97);
    pillGfx.fillRoundedRect(-pillW / 2, pillY - pillH / 2, pillW, pillH, 14);
    pillGfx.lineStyle(1.6, accent.border, 0.98);
    pillGfx.strokeRoundedRect(-pillW / 2, pillY - pillH / 2, pillW, pillH, 14);
    const pillTxt = this.scene.add
      .text(0, pillY, summary.outcomeLabel, {
        fontFamily: font,
        fontSize: "15px",
        fontStyle: "bold",
        color: accent.text,
        stroke: "#090502",
        strokeThickness: 2.5,
        resolution,
      })
      .setOrigin(0.5);
    card.add([pillGfx, pillTxt]);

    // Final Score
    const scoreTxt = this.scene.add
      .text(
        0,
        -16,
        UI_STRINGS.GAME_OVER.FINAL_SCORE(summary.mySouls, summary.opponentSouls),
        {
          fontFamily: font,
          fontSize: "28px",
          fontStyle: "bold",
          color: "#fffbeb",
          stroke: "#090502",
          strokeThickness: 3.5,
          resolution,
        },
      )
      .setOrigin(0.5)
      .setShadow(1, 2, "rgba(0,0,0,0.85)", 3);
    const soulsSub = this.scene.add
      .text(0, 14, UI_STRINGS.GAME_OVER.SOULS_SUBTITLE, {
        fontFamily: font,
        fontSize: "13px",
        fontStyle: "bold",
        color: "#e7d6b9",
        resolution,
      })
      .setOrigin(0.5);
    card.add([scoreTxt, soulsSub]);

    // Divider
    const div = this.scene.add.graphics();
    div.lineStyle(1.2, COLISEUM_BRONZE_BORDER, 0.6);
    div.lineBetween(-w / 2 + 22, 34, w / 2 - 22, 34);
    card.add(div);

    // Metadata rows: Match Time, Turns Played, Starting Player
    const startPlayerDisplay = summary.startingPlayerName
      ? UI_STRINGS.GAME_OVER.STARTING_PLAYER_VALUE(summary.startingPlayerName)
      : UI_STRINGS.GAME_OVER.STARTING_PLAYER_FALLBACK;

    const rows: Array<[string, string]> = [
      [UI_STRINGS.GAME_OVER.DURATION_LABEL, formatMatchClock(summary.durationMs)],
      [UI_STRINGS.GAME_OVER.TURNS_LABEL, String(summary.totalTurns)],
      [UI_STRINGS.GAME_OVER.STARTING_PLAYER_LABEL, startPlayerDisplay],
    ];

    rows.forEach(([label, val], idx) => {
      const ry = 55 + idx * 27;
      const lblObj = this.scene.add
        .text(-w / 2 + 24, ry, label, {
          fontFamily: font,
          fontSize: "15px",
          fontStyle: "bold",
          color: "#efe3ce",
          resolution,
        })
        .setOrigin(0, 0.5);
      const valObj = this.scene.add
        .text(w / 2 - 24, ry, val, {
          fontFamily: font,
          fontSize: "16px",
          fontStyle: "bold",
          color: idx === 2 ? "#ffe57f" : "#fffbeb",
          stroke: "#090502",
          strokeThickness: 2,
          resolution,
        })
        .setOrigin(1, 0.5);
      const maxValW = w * 0.52;
      if (valObj.width > maxValW) {
        valObj.setScale(Math.max(0.72, maxValW / valObj.width));
      }
      card.add([lblObj, valObj]);
    });

    return card;
  }

  private buildReadOnlyLocalDeckTile(
    deck: DeckMetadata,
  ): Phaser.GameObjects.Container {
    const resolution = ViewportManager.getTextResolution();
    const font = "'Segoe UI', 'Trebuchet MS', Arial, sans-serif";
    const w = this.cardW;
    const h = this.cardH;
    const tier = resolveTierStyle(deck);
    const tile = this.scene.add.container(0, 0);

    const bg = this.scene.add.graphics();
    bg.fillStyle(0x000000, 0.58);
    bg.fillRoundedRect(-w / 2 + 4, -h / 2 + 5, w, h, 13);
    bg.fillStyle(tier.fillColor, 0.96);
    bg.fillRoundedRect(-w / 2, -h / 2, w, h, 13);
    bg.lineStyle(2.4, tier.borderColor, 0.98);
    bg.strokeRoundedRect(-w / 2, -h / 2, w, h, 13);
    bg.lineStyle(1, COLISEUM_GOLD, 0.4);
    bg.strokeRoundedRect(-w / 2 + 5, -h / 2 + 5, w - 10, h - 10, 10);
    tile.add(bg);

    // Status Tag ("Deck Stats Updated ✓")
    const updatedTag = this.scene.add
      .text(0, -h / 2 + 19, UI_STRINGS.GAME_OVER.DECK_UPDATED_HEADER, {
        fontFamily: font,
        fontSize: "13px",
        fontStyle: "bold",
        color: "#86efac",
        stroke: "#052e16",
        strokeThickness: 2.5,
        resolution,
      })
      .setOrigin(0.5);

    // Deck Name Bar
    const rawName = deck.name || "";
    const shortName = rawName.length > 26 ? `${rawName.slice(0, 24)}...` : rawName;
    const titleBar = this.scene.add.graphics();
    titleBar.fillStyle(0x120b06, 0.85);
    titleBar.fillRoundedRect(-w / 2 + 16, -h / 2 + 34, w - 32, 30, 6);
    const deckTitle = this.scene.add
      .text(0, -h / 2 + 49, shortName, {
        fontFamily: font,
        fontSize: "16px",
        fontStyle: "bold",
        color: "#ffe57f",
        stroke: "#090502",
        strokeThickness: 2.5,
        resolution,
      })
      .setOrigin(0.5);
    tile.add([updatedTag, titleBar, deckTitle]);

    // Banner + Champion Medallion
    const bannerW = w - 32;
    const bannerH = 92;
    const bannerY = -2;
    const bannerBg = this.scene.add.graphics();
    bannerBg.fillStyle(INNER_CARD_FILL, 0.94);
    bannerBg.fillRoundedRect(-bannerW / 2, bannerY - bannerH / 2, bannerW, bannerH, 8);
    bannerBg.lineStyle(1.2, COLISEUM_GOLD, 0.55);
    bannerBg.strokeRoundedRect(-bannerW / 2, bannerY - bannerH / 2, bannerW, bannerH, 8);
    tile.add(bannerBg);

    const assetMgr = this.scene.registry?.get?.("assetManager") as AssetManager | undefined;
    const heroCard = deck.visuals?.heroCharacterCardId
      ? CardRepository.get(deck.visuals.heroCharacterCardId)
      : undefined;
    const evilCard = deck.visuals?.evilCharacterCardId
      ? CardRepository.get(deck.visuals.evilCharacterCardId)
      : undefined;
    const fallbackBackKey = resolveCardBackTextureKey(this.scene);

    const addChampionThumb = (cardEntry: any, cx: number) => {
      const thumbW = 58;
      const thumbH = 78;
      const imgFile = cardEntry?.ImageFile || "";
      const hasLoadedCard = Boolean(
        imgFile && this.scene.textures?.exists(`card-${imgFile}`),
      );
      const texKey = hasLoadedCard ? `card-${imgFile}` : fallbackBackKey;
      const sprite = this.scene.add.image(cx, bannerY, texKey).setDisplaySize(thumbW, thumbH);
      const frame = this.scene.add.graphics();
      frame.lineStyle(2, COLISEUM_GOLD, 0.95);
      frame.strokeRoundedRect(cx - thumbW / 2, bannerY - thumbH / 2, thumbW, thumbH, 4);
      tile.add([sprite, frame]);

      if (imgFile && !hasLoadedCard && assetMgr) {
        assetMgr.loadCardImage(`card-${imgFile}`, `/assets/cards/${imgFile}.jpg`, (k) => {
          if (sprite.scene && this.scene.textures?.exists(k)) {
            sprite.setTexture(k).setDisplaySize(thumbW, thumbH);
          }
        });
      }
    };

    if (heroCard && evilCard) {
      addChampionThumb(heroCard, -44);
      addChampionThumb(evilCard, 44);
    } else {
      addChampionThumb(heroCard || evilCard, 0);
    }

    // Brigade Gems + Format Pill + Card Counts Row
    const infoY = 63;
    const brigades = (deck.brigades || []).slice(0, 6);
    const gemGfx = this.scene.add.graphics();
    brigades.forEach((bName, i) => {
      const color =
        BRIGADE_COLORS[bName] ??
        (BRIGADE_COLORS as any)[`${bName} Good`] ??
        (BRIGADE_COLORS as any)[`${bName} Evil`] ??
        0x94a3b8;
      const gx = -w / 2 + 26 + i * 17;
      gemGfx.fillStyle(color, 1).fillCircle(gx, infoY, 6);
      gemGfx.lineStyle(1.2, 0x000000, 0.9).strokeCircle(gx, infoY, 6);
    });
    tile.add(gemGfx);

    const fmtPill = this.scene.add
      .text(0, infoY, resolveFormatShortCode(deck.format), {
        fontFamily: font,
        fontSize: "13px",
        fontStyle: "bold",
        color: "#ffe57f",
        backgroundColor: "#120b06",
        padding: { x: 8, y: 3 },
        resolution,
      })
      .setOrigin(0.5);

    const countsTxt = this.scene.add
      .text(
        w / 2 - 20,
        infoY,
        UI_STRINGS.GAME_OVER.DECK_CARDS_FORMAT(
          deck.cardCount?.main || 0,
          deck.cardCount?.reserve || 0,
        ),
        {
          fontFamily: font,
          fontSize: "13px",
          fontStyle: "bold",
          color: "#efe3ce",
          resolution,
        },
      )
      .setOrigin(1, 0.5);
    tile.add([fmtPill, countsTxt]);

    // Updated W/L/T Stats Footer Bar with +1 Highlight Pill
    const statsBarY = h / 2 - 26;
    const statsBarGfx = this.scene.add.graphics();
    statsBarGfx.fillStyle(0x120b06, 0.88);
    statsBarGfx.fillRoundedRect(-w / 2 + 16, statsBarY - 16, w - 32, 32, 6);
    statsBarGfx.lineStyle(1.2, tier.borderColor, 0.72);
    statsBarGfx.strokeRoundedRect(-w / 2 + 16, statsBarY - 16, w - 32, 32, 6);

    const st = deck.stats;
    const recordStr = UI_STRINGS.GAME_OVER.DECK_RECORD_FORMAT(
      st?.wins?.full || 0,
      st?.wins?.partial || 0,
      st?.losses?.full || 0,
      st?.losses?.partial || 0,
      st?.ties || 0,
    );
    const statsTxt = this.scene.add
      .text(-14, statsBarY, recordStr, {
        fontFamily: font,
        fontSize: "15px",
        fontStyle: "bold",
        color: "#ffe57f",
        stroke: "#090502",
        strokeThickness: 2,
        resolution,
      })
      .setOrigin(0.5);
    const maxStatsW = w - 84;
    if (statsTxt.width > maxStatsW) {
      statsTxt.setScale(Math.max(0.75, maxStatsW / statsTxt.width));
    }

    const deltaTag = this.scene.add
      .text(w / 2 - 36, statsBarY, UI_STRINGS.GAME_OVER.STAT_DELTA_BADGE, {
        fontFamily: font,
        fontSize: "13px",
        fontStyle: "bold",
        color: "#052e16",
        backgroundColor: "#4ade80",
        padding: { x: 6, y: 3 },
        resolution,
      })
      .setOrigin(0.5);

    tile.add([statsBarGfx, statsTxt, deltaTag]);
    return tile;
  }
}
