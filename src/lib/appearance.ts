/**
 * Transparency system. Every visual knob is a CSS custom property on :root, so moving a
 * slider restyles the whole app on the next frame with zero React re-renders.
 *
 *   --win-alpha    opacity of the app's own backdrop (mesh + tint). Lower = more of the
 *                  native Mica/Acrylic material (and the desktop) shows through.
 *   --glass-alpha  fill opacity of glass surfaces (cards, panels, controls).
 *   --glass-blur   backdrop-filter blur radius of glass surfaces.
 *   --mesh-blur    extra blur applied to the artwork gradient mesh.
 *   --ui-alpha     overall opacity of foreground UI chrome (not text contrast-critical).
 */
export type NativeEffect = "mica" | "acrylic" | "tabbed" | "blur" | "none";

export interface Appearance {
  windowAlpha: number;
  glassAlpha: number;
  glassBlur: number;
  meshBlur: number;
  uiAlpha: number;
  effect: NativeEffect;
  animateBackground: boolean;
}

export const defaultAppearance: Appearance = {
  windowAlpha: 0.88,
  glassAlpha: 0.14,
  glassBlur: 28,
  meshBlur: 40,
  uiAlpha: 1,
  effect: "mica",
  animateBackground: true,
};

export function applyAppearance(a: Appearance) {
  const s = document.documentElement.style;
  s.setProperty("--win-alpha", String(a.windowAlpha));
  s.setProperty("--glass-alpha", String(a.glassAlpha));
  s.setProperty("--glass-blur", `${a.glassBlur}px`);
  s.setProperty("--mesh-blur", `${a.meshBlur}px`);
  s.setProperty("--ui-alpha", String(a.uiAlpha));
}
