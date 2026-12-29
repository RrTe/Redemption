// client/src/ui/utils/GoldRayBurstHelper.ts
import Phaser from "phaser";

const RAY_TEXTURE_KEY = "gold_ray_burst";
const FALLBACK_GLOW_TEXTURE_KEY = "procedural_light_glow";

export interface GoldRayBurstController {
  baseGlow: Phaser.GameObjects.Image;
  ray1: Phaser.GameObjects.Image;
  ray2: Phaser.GameObjects.Image;
  setTargetWidth: (displayWidth: number) => void;
  activate: (immediate?: boolean) => void;
  deactivate: (immediate?: boolean) => void;
  destroy: () => void;
}

/**
 * Ensures the procedural 512x512 golden ray-burst texture (and a fallback soft radial
 * glow texture if `light_glow` was not preloaded in the active scene) exist in Phaser's cache.
 */
export function ensureGoldRayBurstTextures(scene: Phaser.Scene): {
  rayKey: string;
  glowKey: string;
} {
  if (scene.textures && !scene.textures.exists(RAY_TEXTURE_KEY)) {
    const size = 512;
    const rt = scene.make.graphics({ x: 0, y: 0 });
    const centerX = size / 2;
    const centerY = size / 2;
    const rayCount = 36;
    const outerRadius = size / 2;

    for (let r = outerRadius; r > 10; r -= 4) {
      const alpha = Math.pow(1 - r / outerRadius, 2.8) * 0.15;
      rt.fillStyle(0xffffff, alpha);
      rt.fillCircle(centerX, centerY, r);
    }

    for (let i = 0; i < rayCount; i++) {
      const angle = (i / rayCount) * Math.PI * 2;
      const length = outerRadius * (0.6 + 0.4 * Math.sin(i * 3.5));

      rt.lineStyle(1.8, 0xffffff, 0.04);
      rt.beginPath();
      rt.moveTo(centerX, centerY);
      rt.lineTo(
        centerX + Math.cos(angle) * length,
        centerY + Math.sin(angle) * length,
      );
      rt.strokePath();
    }

    rt.generateTexture(RAY_TEXTURE_KEY, size, size);
    rt.destroy();
  }

  const hasPreloadedGlow = Boolean(scene.textures?.exists("light_glow"));
  if (!hasPreloadedGlow && scene.textures && !scene.textures.exists(FALLBACK_GLOW_TEXTURE_KEY)) {
    const size = 512;
    const rt = scene.make.graphics({ x: 0, y: 0 });
    const center = size / 2;
    for (let r = center; r > 8; r -= 6) {
      const alpha = Math.pow(1 - r / center, 2.4) * 0.18;
      rt.fillStyle(0xffffff, alpha);
      rt.fillCircle(center, center, r);
    }
    rt.generateTexture(FALLBACK_GLOW_TEXTURE_KEY, size, size);
    rt.destroy();
  }

  return {
    rayKey: RAY_TEXTURE_KEY,
    glowKey: hasPreloadedGlow ? "light_glow" : FALLBACK_GLOW_TEXTURE_KEY,
  };
}

/**
 * Creates the layered rotating golden ray-burst aura shared between `MenuTile`
 * (Hub screen hover) and `FirstPlayerOverlay` (winning Rarity Draw card highlight).
 */
export function createGoldRayBurstLayers(
  scene: Phaser.Scene,
  container: Phaser.GameObjects.Container,
  displayWidth: number,
): GoldRayBurstController {
  const { rayKey, glowKey } = ensureGoldRayBurstTextures(scene);
  let rayScale = (displayWidth * 1.5) / 512;

  const baseGlow = scene.add.image(0, 0, glowKey);
  baseGlow.setScale((displayWidth * 1.8) / 512);
  baseGlow.setTint(0xff8c00);
  baseGlow.setAlpha(0);
  baseGlow.setBlendMode(Phaser.BlendModes.ADD);
  container.add(baseGlow);

  const ray1 = scene.add.image(0, 0, rayKey);
  ray1.setScale(rayScale);
  ray1.setTint(0xffd700);
  ray1.setAlpha(0);
  ray1.setBlendMode(Phaser.BlendModes.ADD);
  container.add(ray1);

  const ray2 = scene.add.image(0, 0, rayKey);
  ray2.setScale(rayScale * 1.15);
  ray2.setTint(0xffa500);
  ray2.setAlpha(0);
  ray2.setBlendMode(Phaser.BlendModes.ADD);
  container.add(ray2);

  let activeTweens: Phaser.Tweens.Tween[] = [];

  const stopLoopTweens = () => {
    activeTweens.forEach((t) => t?.stop?.());
    activeTweens = [];
  };

  return {
    baseGlow,
    ray1,
    ray2,
    setTargetWidth(newWidth: number) {
      rayScale = (newWidth * 1.5) / 512;
      baseGlow.setScale((newWidth * 1.8) / 512);
      ray1.setScale(rayScale);
      ray2.setScale(rayScale * 1.15);
    },
    activate(immediate = false) {
      stopLoopTweens();
      scene.tweens?.killTweensOf?.([baseGlow, ray1, ray2]);
      if (immediate) {
        baseGlow.setAlpha(0.5);
        ray1.setAlpha(0.7);
        ray2.setAlpha(0.7);
      } else {
        scene.tweens.add({
          targets: [baseGlow, ray1, ray2],
          alpha: (target: any) => (target === baseGlow ? 0.5 : 0.7),
          duration: 200,
          ease: "Cubic.easeOut",
        });
      }

      const tweenRay1 = scene.tweens.add({
        targets: ray1,
        angle: 360,
        duration: 12000,
        repeat: -1,
      });
      const tweenRay2 = scene.tweens.add({
        targets: ray2,
        angle: -360,
        duration: 18000,
        repeat: -1,
      });
      const tweenPulse = scene.tweens.add({
        targets: [ray1, ray2],
        scaleX: (_t: any, _k: any, _v: any, idx: number) =>
          (idx === 0 ? rayScale : rayScale * 1.15) * 1.12,
        scaleY: (_t: any, _k: any, _v: any, idx: number) =>
          (idx === 0 ? rayScale : rayScale * 1.15) * 1.12,
        duration: 1500,
        yoyo: true,
        repeat: -1,
        ease: "Sine.easeInOut",
      });
      activeTweens = [tweenRay1, tweenRay2, tweenPulse];
    },
    deactivate(immediate = false) {
      stopLoopTweens();
      scene.tweens?.killTweensOf?.([baseGlow, ray1, ray2]);
      if (immediate) {
        baseGlow.setAlpha(0);
        ray1.setAlpha(0);
        ray2.setAlpha(0);
      } else {
        scene.tweens.add({
          targets: [baseGlow, ray1, ray2],
          alpha: 0,
          duration: 200,
          ease: "Cubic.easeOut",
        });
      }
      ray1.setAngle(0);
      ray2.setAngle(0);
      ray1.setScale(rayScale);
      ray2.setScale(rayScale * 1.15);
    },
    destroy() {
      stopLoopTweens();
      scene.tweens?.killTweensOf?.([baseGlow, ray1, ray2]);
    },
  };
}
