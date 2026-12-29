// client/src/ui/components/MatchStatusHUD.ts
import Phaser from "phaser";
import type { GameLayout } from "../layout";
import type { RoomState, PlayerState } from "../../../../shared/types";
import { ViewportManager } from "../managers/ViewportManager";
import { TooltipManager } from "../managers/TooltipManager";
import { UI_STRINGS } from "../../constants/uiStrings";

const COLISEUM_SLATE_BG = 0x0f172a;
const COLISEUM_GOLD_BORDER = 0xd4af37;
const FIRST_BADGE_FILL = 0x3b2506;
const FIRST_BADGE_BORDER = 0xffd700;

/**
 * Formats an elapsed millisecond duration into `MM:SS`.
 *
 * @param durationMs Elapsed duration in milliseconds.
 * @returns Zero-padded `MM:SS` string.
 */
export function formatMatchClock(durationMs: number): string {
  const totalSec = Math.max(0, Math.floor((Number(durationMs) || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Resolves the authoritative redeemed soul count for a player across numeric tracking and LoR pile.
 *
 * @param player PlayerState snapshot.
 * @returns Current Redeemed Soul count.
 */
export function resolvePlayerSoulCount(player?: PlayerState | null): number {
  if (!player) return 0;
  const numeric = Number(player.redeemedSouls || 0);
  const zoneLen = Number(player.land_of_redemption?.length || 0);
  return Math.max(numeric, zoneLen);
}

/**
 * Permanent Match HUD rendering:
 * 1. Souls Score Badge (`Souls: X : Y`) top-left of `opponentHand`
 * 2. Live Match Clock (`MM:SS`) top-right of `opponentHand` (left of `modeIndicator` & `phaseBar`)
 * 3. Golden `"1st"` Starting Player Badge next to the starting player's name
 *
 * Strictly positioned from dynamic `GameLayout` rectangles (`scoreBadge`, `matchTimer`, `buttonScale`)
 * without hardcoded screen coordinates.
 */
export class MatchStatusHUD {
  private scene: Phaser.Scene;
  private layout: GameLayout;

  private scoreContainer: Phaser.GameObjects.Container;
  private scoreBg: Phaser.GameObjects.Graphics;
  private scoreText: Phaser.GameObjects.Text;
  private scoreHit: Phaser.GameObjects.Rectangle;

  private timerContainer: Phaser.GameObjects.Container;
  private timerBg: Phaser.GameObjects.Graphics;
  private timerText: Phaser.GameObjects.Text;
  private timerHit: Phaser.GameObjects.Rectangle;

  private firstBadgeContainer: Phaser.GameObjects.Container;
  private firstBadgeBg: Phaser.GameObjects.Graphics;
  private firstBadgeText: Phaser.GameObjects.Text;
  private firstBadgeHit: Phaser.GameObjects.Rectangle;

  private tickEvent: Phaser.Time.TimerEvent | null = null;
  private observedServerStartAt = 0;
  private localAnchorStartMs = 0;
  private frozenDurationMs: number | null = null;
  private lastStartingPlayerId = "";
  private lastMySessionId = "";
  private lastOpponentSessionId = "";
  private playerInfoRef?: Phaser.GameObjects.BitmapText;
  private opponentInfoRef?: Phaser.GameObjects.BitmapText;

  constructor(
    scene: Phaser.Scene,
    layout: GameLayout,
    refs?: {
      playerInfoText?: Phaser.GameObjects.BitmapText;
      opponentInfoText?: Phaser.GameObjects.BitmapText;
    },
  ) {
    this.scene = scene;
    this.layout = layout;
    this.playerInfoRef = refs?.playerInfoText;
    this.opponentInfoRef = refs?.opponentInfoText;

    const resolution = ViewportManager.getTextResolution();
    const fontFamily = "'Segoe UI', 'Trebuchet MS', Arial, sans-serif";

    // 1. Score Badge (top-left beside opponentHand)
    this.scoreContainer = scene.add.container(0, 0).setDepth(20);
    this.scoreBg = scene.add.graphics();
    this.scoreText = scene.add
      .text(0, 0, UI_STRINGS.MATCH_HUD.SOULS_SCORE(0, 0), {
        fontFamily,
        fontSize: "20px",
        fontStyle: "bold",
        color: "#e9cd45",
        resolution,
      })
      .setOrigin(0.5)
      .setShadow(0, 1, "rgba(0,0,0,0.9)", 2, false, true);
    this.scoreHit = scene.add
      .rectangle(0, 0, 198, 42, 0x000000, 0)
      .setInteractive({ useHandCursor: true });
    this.bindTooltip(this.scoreHit, UI_STRINGS.MATCH_HUD.SOULS_TOOLTIP);
    this.scoreContainer.add([this.scoreBg, this.scoreText, this.scoreHit]);

    // 2. Match Clock Badge (top-right beside opponentHand, left of phaseBar)
    this.timerContainer = scene.add.container(0, 0).setDepth(20);
    this.timerBg = scene.add.graphics();
    this.timerText = scene.add
      .text(0, 0, "00:00", {
        fontFamily: "'Consolas', 'Segoe UI', monospace",
        fontSize: "20px",
        fontStyle: "bold",
        color: "#f8fafc",
        resolution,
      })
      .setOrigin(0.5)
      .setShadow(0, 1, "rgba(0,0,0,0.9)", 2, false, true);
    this.timerHit = scene.add
      .rectangle(0, 0, 124, 42, 0x000000, 0)
      .setInteractive({ useHandCursor: true });
    this.bindTooltip(this.timerHit, UI_STRINGS.MATCH_HUD.TIMER_TOOLTIP);
    this.timerContainer.add([this.timerBg, this.timerText, this.timerHit]);

    // 3. Golden "1st" Starting Player Badge
    this.firstBadgeContainer = scene.add.container(0, 0).setDepth(25).setVisible(false);
    this.firstBadgeBg = scene.add.graphics();
    this.firstBadgeText = scene.add
      .text(0, 0, UI_STRINGS.MATCH_HUD.FIRST_PLAYER_BADGE, {
        fontFamily,
        fontSize: "11px",
        fontStyle: "bold",
        color: "#ffd700",
        resolution,
      })
      .setOrigin(0.5)
      .setShadow(0, 1, "rgba(0,0,0,0.9)", 2, false, true);
    this.firstBadgeHit = scene.add
      .rectangle(0, 0, 32, 18, 0x000000, 0)
      .setInteractive({ useHandCursor: true });
    this.bindTooltip(this.firstBadgeHit, UI_STRINGS.MATCH_HUD.FIRST_PLAYER_TOOLTIP);
    this.firstBadgeContainer.add([this.firstBadgeBg, this.firstBadgeText, this.firstBadgeHit]);

    if (scene.time?.addEvent) {
      this.tickEvent = scene.time.addEvent({
        delay: 1000,
        loop: true,
        callback: () => this.refreshTimerText(),
      });
    }

    this.reposition(layout);
  }

  private bindTooltip(target: Phaser.GameObjects.Rectangle, text: string): void {
    target.on("pointerover", () => {
      const bounds = target.getBounds();
      TooltipManager.show(bounds.centerX, bounds.top, text, "top", bounds.height);
    });
    target.on("pointerout", () => {
      TooltipManager.hide();
    });
  }

  /**
   * Repositions and rescales all HUD pills dynamically from `GameLayout`.
   */
  public reposition(newLayout: GameLayout): void {
    this.layout = newLayout;
    const scale = newLayout.buttonScale ?? 1.0;

    // Score pill
    const sRect = newLayout.scoreBadge;
    if (sRect) {
      this.scoreContainer.setPosition(sRect.centerX, sRect.centerY);
      this.drawColiseumPill(this.scoreBg, sRect.width, sRect.height);
      this.scoreHit.setSize(sRect.width, sRect.height);
      this.scoreText.setFontSize(`${Math.max(13, Math.round(20 * scale))}px`);
      this.fitTextToWidth(this.scoreText, sRect.width - 16 * scale);
    }

    // Timer pill
    const tRect = newLayout.matchTimer;
    if (tRect) {
      this.timerContainer.setPosition(tRect.centerX, tRect.centerY);
      this.drawColiseumPill(this.timerBg, tRect.width, tRect.height);
      this.timerHit.setSize(tRect.width, tRect.height);
      this.timerText.setFontSize(`${Math.max(13, Math.round(20 * scale))}px`);
      this.fitTextToWidth(this.timerText, tRect.width - 14 * scale);
    }

    this.repositionFirstPlayerBadge();
  }

  /**
   * Synchronizes Souls score, live match timer anchor, and starting-player badge from `RoomState`.
   */
  public updateState(
    state: RoomState,
    mySessionId: string,
    opponent?: PlayerState,
  ): void {
    const me = state.players?.get?.(mySessionId);
    const mySouls = resolvePlayerSoulCount(me);
    const oppSouls = resolvePlayerSoulCount(opponent);

    this.scoreText.setText(UI_STRINGS.MATCH_HUD.SOULS_SCORE(mySouls, oppSouls));
    if (this.layout?.scoreBadge) {
      this.fitTextToWidth(
        this.scoreText,
        this.layout.scoreBadge.width - 16 * (this.layout.buttonScale ?? 1),
      );
    }

    // Synchronize match clock anchor
    const serverStart = Number(state.matchStartedAt || 0);
    if (serverStart > 0 && serverStart !== this.observedServerStartAt) {
      const justStarted = this.observedServerStartAt === 0 && (state.round || 1) <= 1 && !state.winnerId;
      this.observedServerStartAt = serverStart;
      // Avoid client/server clock-skew jumps when Turn 1 starts live; honor elapsed offset on reconnect
      const rawElapsed = Date.now() - serverStart;
      const initialOffset = justStarted && Math.abs(rawElapsed) < 15000 ? 0 : Math.max(0, rawElapsed);
      this.localAnchorStartMs = Date.now() - initialOffset;
    } else if (serverStart === 0) {
      this.observedServerStartAt = 0;
      this.localAnchorStartMs = 0;
    }

    if (state.winnerId) {
      if (Number(state.matchDurationMs || 0) > 0) {
        this.frozenDurationMs = Number(state.matchDurationMs);
      } else if (this.frozenDurationMs === null && this.localAnchorStartMs > 0) {
        this.frozenDurationMs = Math.max(0, Date.now() - this.localAnchorStartMs);
      }
    } else {
      this.frozenDurationMs = null;
    }
    this.refreshTimerText();

    // Starting player "1st" badge
    this.lastStartingPlayerId = state.startingPlayerId || "";
    this.lastMySessionId = mySessionId;
    this.lastOpponentSessionId = opponent?.sessionId || "";
    this.repositionFirstPlayerBadge();
  }

  private refreshTimerText(): void {
    let elapsedMs = 0;
    if (this.frozenDurationMs !== null) {
      elapsedMs = this.frozenDurationMs;
    } else if (this.localAnchorStartMs > 0) {
      elapsedMs = Math.max(0, Date.now() - this.localAnchorStartMs);
    }
    this.timerText.setText(formatMatchClock(elapsedMs));
    if (this.layout?.matchTimer) {
      this.fitTextToWidth(
        this.timerText,
        this.layout.matchTimer.width - 14 * (this.layout.buttonScale ?? 1),
      );
    }
  }

  private repositionFirstPlayerBadge(): void {
    if (!this.lastStartingPlayerId) {
      this.firstBadgeContainer.setVisible(false);
      return;
    }

    const scale = this.layout?.buttonScale ?? 1.0;
    const badgeW = Math.round(32 * scale);
    const badgeH = Math.round(18 * scale);
    const gap = Math.round(8 * scale);

    this.firstBadgeText.setFontSize(`${Math.max(9, Math.round(11 * scale))}px`);
    this.firstBadgeHit.setSize(badgeW, badgeH);
    this.firstBadgeBg.clear();
    this.firstBadgeBg.fillStyle(0x000000, 0.45);
    this.firstBadgeBg.fillRoundedRect(-badgeW / 2 + 1, -badgeH / 2 + 2, badgeW, badgeH, badgeH / 2);
    this.firstBadgeBg.fillStyle(FIRST_BADGE_FILL, 0.95);
    this.firstBadgeBg.fillRoundedRect(-badgeW / 2, -badgeH / 2, badgeW, badgeH, badgeH / 2);
    this.firstBadgeBg.lineStyle(1.5, FIRST_BADGE_BORDER, 0.95);
    this.firstBadgeBg.strokeRoundedRect(-badgeW / 2, -badgeH / 2, badgeW, badgeH, badgeH / 2);

    const isMeFirst = this.lastStartingPlayerId === this.lastMySessionId;
    const isOppFirst =
      Boolean(this.lastOpponentSessionId) &&
      this.lastStartingPlayerId === this.lastOpponentSessionId;

    if (isMeFirst && this.playerInfoRef) {
      const textW = this.playerInfoRef.width || 90;
      const textH = this.playerInfoRef.height || 22;
      const rawX = this.playerInfoRef.x + textW + gap + badgeW / 2;
      const clampedX = Math.min(this.layout.GAME_WIDTH - badgeW / 2 - 6, rawX);
      this.firstBadgeContainer.setPosition(clampedX, this.playerInfoRef.y + textH * 0.48);
      this.firstBadgeContainer.setVisible(true);
    } else if (isOppFirst && this.opponentInfoRef) {
      const textW = this.opponentInfoRef.width || 110;
      const textH = this.opponentInfoRef.height || 22;
      const rawX = this.opponentInfoRef.x - textW - gap - badgeW / 2;
      const clampedX = Math.max(badgeW / 2 + 6, rawX);
      this.firstBadgeContainer.setPosition(clampedX, this.opponentInfoRef.y + textH * 0.48);
      this.firstBadgeContainer.setVisible(true);
    } else {
      this.firstBadgeContainer.setVisible(false);
    }
  }

  private drawColiseumPill(
    g: Phaser.GameObjects.Graphics,
    w: number,
    h: number,
  ): void {
    const r = Math.min(14, h / 2);
    g.clear();
    g.fillStyle(0x000000, 0.45);
    g.fillRoundedRect(-w / 2 + 2, -h / 2 + 3, w, h, r);
    g.fillStyle(COLISEUM_SLATE_BG, 0.92);
    g.fillRoundedRect(-w / 2, -h / 2, w, h, r);
    g.fillStyle(0xffffff, 0.05);
    g.fillRoundedRect(-w / 2, -h / 2, w, h / 2, { tl: r, tr: r, bl: 0, br: 0 });
    g.lineStyle(1.8, COLISEUM_GOLD_BORDER, 0.9);
    g.strokeRoundedRect(-w / 2, -h / 2, w, h, r);
  }

  private fitTextToWidth(textObj: Phaser.GameObjects.Text, maxWidth: number): void {
    textObj.setScale(1);
    const naturalW = textObj.width || 0;
    if (naturalW > 0 && maxWidth > 0 && naturalW > maxWidth) {
      textObj.setScale(Math.max(0.65, maxWidth / naturalW));
    }
  }

  public destroy(): void {
    if (this.tickEvent) {
      this.tickEvent.remove(false);
      this.tickEvent = null;
    }
    this.scoreContainer.destroy();
    this.timerContainer.destroy();
    this.firstBadgeContainer.destroy();
  }
}
