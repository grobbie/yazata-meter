/**
 * The VU face: a vintage stereo VU movement, as on a classic tape machine's meter block.
 *
 * The geometry is not decoration — the scale's marks, their positions along the arc and the red
 * band all come from the DSP core (`scaleMarkGeometry`), so the face and the movement cannot
 * disagree about where 0 VU is. The core says 0 VU sits at 70% of the arc and +3 VU at 98.9% of
 * it, which is what makes the top of the scale crowd the way a real VU's does.
 *
 * Updates move the needle with a CSS transform and touch nothing else, per docs/DRAWING.md: a
 * meter that changes layout at playback rate collapses to a few frames a second inside LUNA.
 */

import type { MeterCore } from '../core/core';
import { scaleMarkGeometry } from '../logic';

/** SVG user-space geometry, all in one place so the drawing reads like the instrument. */
const VIEW = { width: 240, height: 222 };
const CARD = { x: 8, y: 8, width: 224, height: 206, radius: 12 };
/** The cream face inside the aluminium frame: everything drawn is kept inside this. */
const FACE_INSET = 7;
const PIVOT = { x: 120, y: 194 };
// The radii are bounded by the frame, not chosen for looks: from this pivot the nearest edge of
// the face is 105 units away, and the extremes of the sweep are at ±45°, so nothing may reach past
// 105 * cos(45°) ≈ 148 units or it leaves the card. Ticks, numerals and the needle all sit inside
// that, with the needle overshooting the scale slightly as a real one does.
const TICK_OUTER = 132;
const TICK_INNER_MAJOR = 116;
const TICK_INNER_MINOR = 125;
// Numerals sit at two radii and alternate, which is how a real VU face fits "-3 -2 -1 0 +1 +2 +3"
// into the crowded top of the scale without the numbers touching.
const NUMERAL_RADIUS_NEAR = 96;
const NUMERAL_RADIUS_FAR = 109;
const RED_BAND_RADIUS = TICK_OUTER + 5;
const LABEL_POSITION = { x: 30, y: 190 };
/**
 * The maker's signature, in the upper left of the face.
 *
 * Not the top centre, which is the obvious place for a maker's name and the wrong one: at 0 VU —
 * the commonest reading on a calibrated meter — the needle points straight up into exactly that
 * space. The needle is a straight line from the pivot to a tip at most `NEEDLE_LENGTH` away, so it
 * can never rise above `PIVOT.y - NEEDLE_LENGTH`; the signature's lowest point is kept above that,
 * which makes the placement a fact rather than a judgement. `ascender` and `descender` are its
 * glyph box around the baseline, for the same reason.
 *
 * The size is set by the same ceiling, not by taste: Sacramento's ink spans about 1.45em, and the
 * band between the face's top edge and that ceiling is 34 units, so 22 is the largest size that
 * fits with margin at both ends. Measured from the rendered text, not assumed from the font's
 * nominal size — the first attempt at 28 units reached 3.9 units into the needle's reach.
 */
const SIGNATURE = { x: 26, y: 40, size: 22, text: 'Yazata', ascender: 20, descender: 12 };
const NEEDLE_LENGTH = 141;
const SWEEP_DEG = 90; // -45 .. +45, from the bottom of the scale to the top
const MIN_DEG = -45;

const pointAt = (fraction: number, radius: number): { x: number; y: number } => {
  const degrees = (MIN_DEG + SWEEP_DEG * fraction) * (Math.PI / 180);
  return {
    x: PIVOT.x + radius * Math.sin(degrees),
    y: PIVOT.y - radius * Math.cos(degrees),
  };
};

/**
 * The face's drawing parameters, exported so that "does it fit inside the frame" is a test rather
 * than a judgement call. `tests/face-geometry.test.ts` walks the whole sweep with these.
 */
export const FACE_GEOMETRY = {
  view: VIEW,
  card: CARD,
  faceInset: FACE_INSET,
  pivot: PIVOT,
  tickOuter: TICK_OUTER,
  tickInnerMajor: TICK_INNER_MAJOR,
  tickInnerMinor: TICK_INNER_MINOR,
  numeralNear: NUMERAL_RADIUS_NEAR,
  numeralFar: NUMERAL_RADIUS_FAR,
  redBandRadius: RED_BAND_RADIUS,
  needleLength: NEEDLE_LENGTH,
  labelPosition: LABEL_POSITION,
  signature: SIGNATURE,
  sweepDeg: SWEEP_DEG,
  minDeg: MIN_DEG,
  /** A point on the face, so a test can check the drawing rather than a copy of its numbers. */
  pointAt,
} as const;

/** An arc path between two needle fractions at one radius. */
const arcPath = (fromFraction: number, toFraction: number, radius: number): string => {
  const a = pointAt(fromFraction, radius);
  const b = pointAt(toFraction, radius);
  const largeArc = Math.abs(toFraction - fromFraction) * SWEEP_DEG > 180 ? 1 : 0;
  return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${b.x.toFixed(2)} ${b.y.toFixed(2)}`;
};

export interface VuFace {
  element: SVGSVGElement;
  /** Point the needle at an angle in degrees, as the core computes it. */
  setNeedle(degrees: number): void;
  setClip(clipped: boolean): void;
  /** The warm backlight a tape machine's meters have when the transport runs. */
  setPlaying(playing: boolean): void;
}

/**
 * Builds one face. `label` names the channel ("L", "R"); `core` supplies the scale.
 */
export function createVuFace(label: string, core: MeterCore): VuFace {
  const marks = scaleMarkGeometry(core);
  const deflectionOf = (vu: number): number => core.deflection(vu);

  const minorTicks: string[] = [];
  for (let vu = Math.ceil(core.scaleMarks[0] ?? -20); vu <= Math.floor(core.redBand.to); vu += 1) {
    const fraction = deflectionOf(vu);
    const from = pointAt(fraction, TICK_INNER_MINOR);
    const to = pointAt(fraction, TICK_OUTER - 4);
    minorTicks.push(
      `<line x1="${from.x.toFixed(2)}" y1="${from.y.toFixed(2)}" x2="${to.x.toFixed(2)}" y2="${to.y.toFixed(2)}"/>`,
    );
  }

  const majorTicks = marks
    .map((mark, index) => {
      const fraction = mark.deflection;
      const from = pointAt(fraction, TICK_INNER_MAJOR);
      const to = pointAt(fraction, TICK_OUTER);
      // Alternate the numerals between two radii so the crowded top of the scale stays readable.
      const radius = index % 2 === 0 ? NUMERAL_RADIUS_NEAR : NUMERAL_RADIUS_FAR;
      const numeral = pointAt(fraction, radius);
      const text = mark.vu > 0 ? `+${mark.vu}` : `${mark.vu}`;
      return (
        `<line class="tick ${mark.inRed ? 'tick-red' : ''}" x1="${from.x.toFixed(2)}" y1="${from.y.toFixed(2)}"` +
        ` x2="${to.x.toFixed(2)}" y2="${to.y.toFixed(2)}"/>` +
        `<text class="numeral ${mark.inRed ? 'numeral-red' : ''}" x="${numeral.x.toFixed(2)}" y="${(numeral.y + 4).toFixed(2)}"` +
        ` text-anchor="middle">${text}</text>`
      );
    })
    .join('');

  const redBand = `<path class="red-band" d="${arcPath(deflectionOf(core.redBand.from), deflectionOf(core.redBand.to), RED_BAND_RADIUS)}"/>`;
  const scaleArc = `<path class="scale-arc" d="${arcPath(0, 1, TICK_OUTER)}"/>`;

  const markup = `
<svg class="face" viewBox="0 0 ${VIEW.width} ${VIEW.height}" preserveAspectRatio="xMidYMid meet" role="img"
     aria-label="VU meter, channel ${label}">
  <defs>
    <linearGradient id="alu-${label}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#d8d8d4"/>
      <stop offset="0.45" stop-color="#b9b9b4"/>
      <stop offset="0.55" stop-color="#a8a8a3"/>
      <stop offset="1" stop-color="#8e8e8a"/>
    </linearGradient>
    <linearGradient id="card-${label}" x1="0" y1="0" x2="0.2" y2="1">
      <stop offset="0" stop-color="#f2ead4"/>
      <stop offset="0.7" stop-color="#e8dfc6"/>
      <stop offset="1" stop-color="#d9cfb2"/>
    </linearGradient>
    <radialGradient id="lamp-${label}" cx="0.5" cy="0.82" r="0.75">
      <stop offset="0" stop-color="#fff3c4" stop-opacity="0.85"/>
      <stop offset="1" stop-color="#fff3c4" stop-opacity="0"/>
    </radialGradient>
  </defs>

  <rect x="${CARD.x}" y="${CARD.y}" width="${CARD.width}" height="${CARD.height}" rx="${CARD.radius}"
        fill="url(#alu-${label})" stroke="#5f5f5c" stroke-width="1"/>
  <rect x="${CARD.x + FACE_INSET}" y="${CARD.y + FACE_INSET}" width="${CARD.width - 2 * FACE_INSET}"
        height="${CARD.height - 2 * FACE_INSET}" rx="8"
        fill="url(#card-${label})" stroke="#8a8272" stroke-width="0.8"/>
  <rect class="lamp" x="${CARD.x + FACE_INSET}" y="${CARD.y + FACE_INSET}" width="${CARD.width - 2 * FACE_INSET}"
        height="${CARD.height - 2 * FACE_INSET}" rx="8" fill="url(#lamp-${label})" opacity="0"/>
  <g class="scale">
    ${minorTicks.join('')}
    ${scaleArc}
    ${redBand}
    ${majorTicks}
  </g>
  <text class="signature" x="${SIGNATURE.x}" y="${SIGNATURE.y}" font-size="${SIGNATURE.size}">${SIGNATURE.text}</text>
  <text class="face-label" x="${LABEL_POSITION.x}" y="${LABEL_POSITION.y}" text-anchor="start">${label}</text>
  <g class="needle">
    <line class="needle-body" x1="${PIVOT.x}" y1="${PIVOT.y}"
          x2="${PIVOT.x}" y2="${PIVOT.y - NEEDLE_LENGTH}"/>
    <line class="needle-tip" x1="${PIVOT.x}" y1="${PIVOT.y - (NEEDLE_LENGTH - 26)}"
          x2="${PIVOT.x}" y2="${PIVOT.y - NEEDLE_LENGTH}"/>
  </g>
  <circle class="hub" cx="${PIVOT.x}" cy="${PIVOT.y}" r="9"/>
  <circle class="hub-inner" cx="${PIVOT.x}" cy="${PIVOT.y}" r="4"/>
</svg>`.trim();

  const template = document.createElement('template');
  template.innerHTML = markup;
  const element = template.content.firstElementChild as SVGSVGElement;
  const needle = element.querySelector<SVGGElement>('.needle');
  const lamp = element.querySelector<SVGRectElement>('.lamp');

  // The needle turns about the pivot; the CSS transform is composited, unlike the SVG attribute.
  if (needle) {
    needle.style.transformBox = 'view-box';
    needle.style.transformOrigin = `${PIVOT.x}px ${PIVOT.y}px`;
    needle.style.willChange = 'transform';
  }

  return {
    element,
    setNeedle(degrees: number): void {
      const safe = Number.isFinite(degrees) ? degrees : MIN_DEG;
      if (needle) needle.style.transform = `rotate(${safe.toFixed(2)}deg)`;
    },
    setClip(clipped: boolean): void {
      element.classList.toggle('clip', clipped);
    },
    setPlaying(playing: boolean): void {
      if (lamp) lamp.style.opacity = playing ? '1' : '0';
    },
  };
}
