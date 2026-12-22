// The VU face must stay inside its frame.
//
// A layout bug reached the user because the needle and the red band were longer than the distance
// from the pivot to the frame's inner edge at the extremes of the sweep, so they crossed the metal.
// These tests walk the whole sweep with the drawing's own geometry, so that cannot happen again
// without a failing test rather than a squint at a screenshot.
import { describe, expect, it } from 'vitest';
import { FACE_GEOMETRY } from '../src/ui/face';

const { card, faceInset, pivot, pointAt } = FACE_GEOMETRY;

/** The cream face inside the aluminium frame, which is the region everything must stay in. */
const face = {
  left: card.x + faceInset,
  right: card.x + card.width - faceInset,
  top: card.y + faceInset,
  bottom: card.y + card.height - faceInset,
};

const insideFace = (point: { x: number; y: number }, pad = 0): boolean =>
  point.x - pad >= face.left && point.x + pad <= face.right && point.y - pad >= face.top && point.y + pad <= face.bottom;

/** Every fraction of the sweep, including the two extremes where the fit is tightest. */
const SWEEP = Array.from({ length: 201 }, (_, index) => index / 200);

describe('the VU face geometry', () => {
  it('keeps the whole sweep of the scale arc inside the frame', () => {
    for (const fraction of SWEEP) {
      expect(insideFace(pointAt(fraction, FACE_GEOMETRY.tickOuter)), `at ${fraction}`).toBe(true);
      expect(insideFace(pointAt(fraction, FACE_GEOMETRY.tickInnerMinor)), `at ${fraction}`).toBe(true);
      expect(insideFace(pointAt(fraction, FACE_GEOMETRY.tickInnerMajor)), `at ${fraction}`).toBe(true);
    }
  });

  it('keeps the red band inside the frame', () => {
    for (const fraction of SWEEP) {
      expect(insideFace(pointAt(fraction, FACE_GEOMETRY.redBandRadius)), `at ${fraction}`).toBe(true);
    }
  });

  it('keeps the needle inside the frame at both ends of its travel', () => {
    // The needle is the longest thing on the face, so it is the one that overran.
    for (const fraction of SWEEP) {
      expect(insideFace(pointAt(fraction, FACE_GEOMETRY.needleLength)), `at ${fraction}`).toBe(true);
    }
  });

  it('keeps the numerals inside the frame, allowing for the width of their glyphs', () => {
    // Numerals are centred on their point and the widest is three glyphs ("-20", "+3" is two), so
    // they need horizontal room a bare point does not. 12 units covers it at the face's font size.
    for (const fraction of SWEEP) {
      expect(insideFace(pointAt(fraction, FACE_GEOMETRY.numeralNear), 12), `near at ${fraction}`).toBe(true);
      expect(insideFace(pointAt(fraction, FACE_GEOMETRY.numeralFar), 12), `far at ${fraction}`).toBe(true);
    }
  });

  it('still lets the needle overshoot the scale, as a real one does', () => {
    // The point of keeping the numbers honest: the needle must reach past the tick ring without
    // reaching past the frame.
    expect(FACE_GEOMETRY.needleLength).toBeGreaterThan(FACE_GEOMETRY.tickOuter);
    expect(FACE_GEOMETRY.redBandRadius).toBeGreaterThan(FACE_GEOMETRY.tickOuter);
  });

  it('keeps the printed marks inside the frame', () => {
    expect(insideFace(FACE_GEOMETRY.labelPosition, 14)).toBe(true);
    // The pivot hub is drawn at the bottom centre of the face.
    expect(insideFace(pivot, 9)).toBe(true);
  });

  it('keeps the signature inside the face and clear of the needle', () => {
    const { x, y, ascender, descender, width } = FACE_GEOMETRY.signature;
    const top = y - ascender;
    const bottom = y + descender;
    const left = x - width / 2;
    const right = x + width / 2;
    // The strongest statement here: the needle runs straight from the pivot to a tip at most
    // needleLength away, so nothing above pivot.y - needleLength can ever be crossed by it — at
    // any reading, including 0 VU where it points straight up through the middle of the face.
    const needleCeiling = pivot.y - FACE_GEOMETRY.needleLength;
    expect(bottom).toBeLessThanOrEqual(needleCeiling);
    // The arc's highest point is at the pivot's own height minus the tick radius; the ink must be
    // clear of that too, or it would sit on the scale.
    expect(bottom).toBeLessThanOrEqual(pivot.y - FACE_GEOMETRY.tickOuter);
    // Every corner of the ink box: inside the frame, and outside the tick ring.
    for (const [cornerX, cornerY] of [
      [left, top],
      [right, top],
      [left, bottom],
      [right, bottom],
    ]) {
      expect(insideFace({ x: cornerX, y: cornerY }), `corner ${cornerX},${cornerY}`).toBe(true);
      expect(
        Math.hypot(cornerX - pivot.x, cornerY - pivot.y),
        `corner ${cornerX},${cornerY} must be outside the scale ring`,
      ).toBeGreaterThan(FACE_GEOMETRY.tickOuter);
    }
  });

  it('draws the whole frame inside the viewBox', () => {
    expect(card.x).toBeGreaterThanOrEqual(0);
    expect(card.y).toBeGreaterThanOrEqual(0);
    expect(card.x + card.width).toBeLessThanOrEqual(FACE_GEOMETRY.view.width);
    expect(card.y + card.height).toBeLessThanOrEqual(FACE_GEOMETRY.view.height);
  });

  it('would have caught the bug that shipped', () => {
    // The pre-fix numbers, checked against the same rule: 160 units of needle from a pivot 105
    // units from the frame's edge leaves the frame at ±45°.
    const overrun = pointAt(1, 160);
    expect(insideFace(overrun)).toBe(false);
    const fixed = pointAt(1, FACE_GEOMETRY.needleLength);
    expect(insideFace(fixed)).toBe(true);
  });
});
