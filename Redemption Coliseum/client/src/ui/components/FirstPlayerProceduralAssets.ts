// client/src/ui/components/FirstPlayerProceduralAssets.ts
import Phaser from "phaser";

export const ANTIQUE_COIN_GOLD_TINT = 0xffd269;

const DICE_TEX_SIZE = 120;
const SCISSORS_TEX_SIZE = 128;

const PIP_LAYOUTS: Record<number, ReadonlyArray<[number, number]>> = {
  1: [[0, 0]],
  2: [
    [-25, -25],
    [25, 25],
  ],
  3: [
    [-26, -26],
    [0, 0],
    [26, 26],
  ],
  4: [
    [-25, -25],
    [25, -25],
    [-25, 25],
    [25, 25],
  ],
  5: [
    [-26, -26],
    [26, -26],
    [0, 0],
    [-26, 26],
    [26, 26],
  ],
  6: [
    [-25, -28],
    [25, -28],
    [-25, 0],
    [25, 0],
    [-25, 28],
    [25, 28],
  ],
};

/**
 * Resolves the loaded Coliseum cardback texture key (`"card-back"` in `CardGameScene`,
 * `"cardback"` in Deck Editor / Catacombs).
 */
export function resolveColiseumCardBackKey(scene: Phaser.Scene): string {
  if (scene.textures?.exists("card-back")) return "card-back";
  if (scene.textures?.exists("cardback")) return "cardback";
  return "card-back";
}

/**
 * Returns the procedural 3D dice texture key for die face `value` (`1..6`),
 * lazily generating `"dice_3d_1"`..`"dice_3d_6"` once per Phaser game instance.
 */
export function getProcedural3dDieKey(scene: Phaser.Scene, value: number): string {
  ensureProceduralFirstPlayerTextures(scene);
  const clamped = Math.max(1, Math.min(6, Math.round(value) || 1));
  return `dice_3d_${clamped}`;
}

/**
 * Generates high-contrast 3D ivory-and-gold dice textures (`"dice_3d_1..6"`) and
 * forged steel-and-gold Coliseum shears (`"rps_scissors"`) via `Graphics.generateTexture`.
 */
export function ensureProceduralFirstPlayerTextures(scene: Phaser.Scene): void {
  if (!scene.textures || typeof scene.make?.graphics !== "function") return;

  for (let face = 1; face <= 6; face++) {
    const key = `dice_3d_${face}`;
    if (!scene.textures.exists(key)) {
      generateSingle3dDieTexture(scene, key, face);
    }
  }

  if (!scene.textures.exists("rps_scissors")) {
    generateColiseumScissorsTexture(scene, "rps_scissors");
  }
}

function generateSingle3dDieTexture(
  scene: Phaser.Scene,
  key: string,
  face: number,
): void {
  const g = scene.make.graphics({ x: 0, y: 0 }, false);
  const cx = DICE_TEX_SIZE / 2;
  const cy = DICE_TEX_SIZE / 2;
  const body = 98;
  const half = body / 2;
  const radius = 20;

  // 1. Cast drop shadow
  g.fillStyle(0x000000, 0.42);
  g.fillRoundedRect(cx - half + 4, cy - half + 6, body, body, radius);

  // 2. Outer 3D stone/bronze base bevel (bottom-right depth)
  g.fillStyle(0x7a5c38, 1);
  g.fillRoundedRect(cx - half, cy - half, body, body, radius);

  // 3. Top-left 3D light bevel
  g.fillStyle(0xfffdf5, 1);
  g.fillRoundedRect(cx - half + 1, cy - half + 1, body - 5, body - 5, radius - 1);

  // 4. Sculpted warm ivory/alabaster main face
  g.fillStyle(0xf3e5ca, 1);
  g.fillRoundedRect(cx - half + 5, cy - half + 5, body - 10, body - 10, radius - 4);

  // 5. Inner subtle recessed rim & top gloss highlight
  g.lineStyle(2, 0xc6ab80, 0.7);
  g.strokeRoundedRect(cx - half + 6, cy - half + 6, body - 12, body - 12, radius - 5);
  g.fillStyle(0xffffff, 0.34);
  g.fillRoundedRect(cx - half + 10, cy - half + 8, body - 20, 22, 10);

  // 6. Outer dark bronze contour
  g.lineStyle(2.4, 0x3b2612, 0.95);
  g.strokeRoundedRect(cx - half, cy - half, body, body, radius);

  // 7. Recessed burnished gold pips
  const pips = PIP_LAYOUTS[face] || PIP_LAYOUTS[1];
  const pipRadius = face === 1 ? 11.5 : 8.5;
  for (const [dx, dy] of pips) {
    const px = cx + dx;
    const py = cy + dy;
    // Recessed socket shadow
    g.fillStyle(0x4a2c0d, 0.95);
    g.fillCircle(px, py - 0.6, pipRadius + 1.8);
    // Lower socket highlight
    g.fillStyle(0xfff8dc, 0.55);
    g.fillCircle(px + 0.5, py + 1.2, pipRadius + 0.8);
    // Metallic gold body
    g.fillStyle(0xc8961e, 1);
    g.fillCircle(px, py, pipRadius);
    g.fillStyle(0xfacc15, 1);
    g.fillCircle(px - 0.6, py - 0.6, pipRadius * 0.76);
    // Specular glint
    g.fillStyle(0xfffbeb, 0.92);
    g.fillCircle(px - pipRadius * 0.32, py - pipRadius * 0.32, pipRadius * 0.28);
  }

  g.generateTexture(key, DICE_TEX_SIZE, DICE_TEX_SIZE);
  g.destroy();
}

function generateColiseumScissorsTexture(scene: Phaser.Scene, key: string): void {
  const g = scene.make.graphics({ x: 0, y: 0 }, false);
  const cx = SCISSORS_TEX_SIZE / 2;
  const pivotY = 70;

  // Shadow
  g.fillStyle(0x000000, 0.35);
  g.fillCircle(cx + 3, pivotY + 4, 11);

  // Left-leaning blade (bottom-right handle -> top-left tip)
  drawForgedBlade(g, [
    { x: cx + 10, y: pivotY + 12 },
    { x: cx - 38, y: 16 },
    { x: cx - 25, y: 20 },
    { x: cx + 16, y: pivotY + 4 },
  ]);

  // Right-leaning blade (bottom-left handle -> top-right tip)
  drawForgedBlade(g, [
    { x: cx - 10, y: pivotY + 12 },
    { x: cx + 38, y: 16 },
    { x: cx + 25, y: 20 },
    { x: cx - 16, y: pivotY + 4 },
  ]);

  // Golden shanks connecting pivot to finger rings
  g.lineStyle(7, 0x78350f, 1);
  g.lineBetween(cx - 7, pivotY + 6, cx - 24, 96);
  g.lineBetween(cx + 7, pivotY + 6, cx + 24, 96);
  g.lineStyle(4.5, 0xeab308, 1);
  g.lineBetween(cx - 7, pivotY + 6, cx - 24, 96);
  g.lineBetween(cx + 7, pivotY + 6, cx + 24, 96);

  // Ornate golden finger-ring handles
  for (const hx of [cx - 28, cx + 28]) {
    g.lineStyle(7.5, 0x451a03, 0.95);
    g.strokeCircle(hx, 102, 15);
    g.lineStyle(5, 0xd4af37, 1);
    g.strokeCircle(hx, 102, 15);
    g.lineStyle(2, 0xfef08a, 0.85);
    g.strokeCircle(hx - 1, 101, 14.5);
  }

  // Brass pivot medallion
  g.fillStyle(0x451a03, 1);
  g.fillCircle(cx, pivotY, 8.5);
  g.fillStyle(0xd4af37, 1);
  g.fillCircle(cx, pivotY, 6.5);
  g.fillStyle(0xfef9c3, 1);
  g.fillCircle(cx - 1.5, pivotY - 1.5, 2.5);

  g.generateTexture(key, SCISSORS_TEX_SIZE, SCISSORS_TEX_SIZE);
  g.destroy();
}

function drawForgedBlade(
  g: Phaser.GameObjects.Graphics,
  pts: Array<{ x: number; y: number }>,
): void {
  g.fillStyle(0xdbeafe, 1);
  g.fillPoints(pts, true);
  g.lineStyle(2.2, 0x334155, 0.98);
  g.strokePoints(pts, true);
  g.lineStyle(1.6, 0xffffff, 0.9);
  g.lineBetween(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
}

/**
 * Creates a crisp visual node for Rock (`rock1_small.png`), Paper (`scroll_bg`),
 * or Scissors (`rps_scissors`).
 */
export function createRpsSymbolNode(
  scene: Phaser.Scene,
  rpsThrow: "rock" | "paper" | "scissors",
  size: number,
): Phaser.GameObjects.Container {
  ensureProceduralFirstPlayerTextures(scene);
  const node = scene.add.container(0, 0);

  if (rpsThrow === "rock" && scene.textures?.exists("rock1")) {
    const shadow = scene.add
      .image(2, 4, "rock1")
      .setDisplaySize(size * 0.94, size * 0.94)
      .setTint(0x000000)
      .setAlpha(0.45);
    const rock = scene.add.image(0, 0, "rock1").setDisplaySize(size * 0.94, size * 0.94);
    node.add([shadow, rock]);
    return node;
  }

  if (rpsThrow === "paper" && scene.textures?.exists("scroll_bg")) {
    const shadow = scene.add
      .image(2, 4, "scroll_bg")
      .setDisplaySize(size * 0.82, size * 0.96)
      .setAngle(-8)
      .setTint(0x000000)
      .setAlpha(0.42);
    const paper = scene.add
      .image(0, 0, "scroll_bg")
      .setDisplaySize(size * 0.82, size * 0.96)
      .setAngle(-8);
    node.add([shadow, paper]);
    return node;
  }

  if (scene.textures?.exists("rps_scissors")) {
    const shears = scene.add.image(0, 0, "rps_scissors").setDisplaySize(size, size);
    node.add(shears);
    return node;
  }

  const fallback = scene.add
    .text(0, 0, rpsThrow === "rock" ? "🪨" : rpsThrow === "paper" ? "📜" : "✂️", {
      fontSize: `${Math.round(size * 0.65)}px`,
    })
    .setOrigin(0.5);
  node.add(fallback);
  return node;
}

/**
 * Creates an antique gold-tinted Coliseum coin sprite (`coin_heads.png` / `coin_tails.png`
 * with `setTint(0xffd269)`).
 */
export function createAntiqueGoldCoinNode(
  scene: Phaser.Scene,
  face: "heads" | "tails",
  diameter: number,
): {
  container: Phaser.GameObjects.Container;
  coinSprite: Phaser.GameObjects.Image | null;
} {
  const container = scene.add.container(0, 0);
  const texKey = face === "tails" ? "coin_tails" : "coin_heads";

  const rim = scene.add.graphics();
  rim.fillStyle(0x000000, 0.45);
  rim.fillCircle(3, 5, diameter * 0.5);

  if (scene.textures?.exists(texKey)) {
    const sprite = scene.add
      .image(0, 0, texKey)
      .setDisplaySize(diameter, diameter)
      .setTint(ANTIQUE_COIN_GOLD_TINT);
    const ring = scene.add.graphics();
    ring.lineStyle(2, 0xffe57f, 0.72);
    ring.strokeCircle(0, 0, diameter * 0.48);
    container.add([rim, sprite, ring]);
    return { container, coinSprite: sprite };
  }

  rim.fillStyle(0xd4af37, 1);
  rim.fillCircle(0, 0, diameter * 0.48);
  rim.lineStyle(2.5, 0xfff0a0, 1);
  rim.strokeCircle(0, 0, diameter * 0.44);
  const txt = scene.add
    .text(0, 0, face === "tails" ? "T" : "H", {
      fontSize: `${Math.round(diameter * 0.42)}px`,
      fontStyle: "bold",
      color: "#1c0f07",
    })
    .setOrigin(0.5);
  container.add([rim, txt]);
  return { container, coinSprite: null };
}
