import { describe, expect, it } from 'vitest';
import script from '../../public/a/tessa/narkos-dagblad.js?raw';

// The TESSA TV board's background drifts through the day. Text sits
// on it and on the room bands, so every step between the colour stops must keep WCAG AA contrast.
type Rgb = number[];
const rgb = (hex: string): Rgb => {
  const h = hex.length === 4 ? [...hex.slice(1)].map(c => c + c).join('') : hex.slice(1);
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
};
const mix = (a: Rgb, b: Rgb, t: number): Rgb => a.map((x, i) => x + (b[i]! - x) * t);
const lum = (c: Rgb) => {
  const [r, g, b] = c.map(v => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const stops = (period: string) =>
  [...new RegExp(`\\b${period}: \\[(\\[.*\\])\\]`).exec(script)![1]!.matchAll(/#[0-9a-f]{6}/g)].map(m => rgb(m[0]));
const ink = (block: RegExp, name: string) =>
  rgb(new RegExp(`--${name}:(#[0-9a-f]+)`).exec(block.exec(script)![0])![1]!);

describe.each([
  ['day', /#nk\{--ground[^}]*/],
  ['night', /#nk\.night\{--[^}]*/],
] as const)('TESSA board %s light', (period, block) => {
  it.each(['text', 'sub', 'op', 'ane', 'usk', 'tsk', 'stod'])('keeps --%s readable at every step', name => {
    const c = ink(block, name);
    const s = stops(period);
    expect(s.length).toBeGreaterThan(2);
    expect(contrast(c, ink(block, 'band'))).toBeGreaterThanOrEqual(4.5);
    for (let i = 1; i < s.length; i++)
      for (let t = 0; t <= 1; t += 0.05) expect(contrast(c, mix(s[i - 1]!, s[i]!, t))).toBeGreaterThanOrEqual(4.5);
  });
});
