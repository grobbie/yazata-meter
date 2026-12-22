// The 7-segment readout's two string forms.
//
// These are pure functions on purpose: the display is drawn from glyph slots, but the value also
// has to be published as a number for the accessibility label and for anything checking the panel
// against the engine. Gate 3 caught the two being confused — the panel drew "-16.6" while its
// label said "-166" — so both forms are pinned here.
import { describe, expect, it } from 'vitest';
import { formatReadout, formatSpoken } from '../src/ui/ladder';

describe('the readout', () => {
  it('draws four glyph slots, with the decimal point left to the display', () => {
    // Four slots: sign, tens, units, tenths. The point is a separate SVG element, so the string
    // itself has no "." in it — which is exactly why it must never be shown as a value.
    expect(formatReadout(-16.58)).toBe('-166');
    expect(formatReadout(-16.58)).toHaveLength(4);
    // A negative reading keeps its sign and drops the leading digit slot; the display reads
    // "-6.0" because the point is drawn between the last two slots.
    expect(formatReadout(-6.04)).toBe('- 60');
    expect(formatReadout(-0.5)).toBe('- 05');
    expect(formatReadout(0)).toBe('  00');
    expect(formatReadout(3.2)).toBe('  32');
    expect(formatReadout(16.58)).toBe(' 166');
  });

  it('publishes the value as a number, point included', () => {
    expect(formatSpoken(-16.58)).toBe('-16.6');
    expect(formatSpoken(-6.04)).toBe('-6.0');
    expect(formatSpoken(0)).toBe('0.0');
    expect(formatSpoken(-0.5)).toBe('-0.5');
  });

  it('says "no reading" for a silent meter rather than a number', () => {
    expect(formatReadout(Number.NEGATIVE_INFINITY)).toBe('- --');
    expect(formatReadout(Number.NaN)).toBe('- --');
    expect(formatSpoken(Number.NEGATIVE_INFINITY)).toBe('');
    expect(formatSpoken(Number.NaN)).toBe('');
  });

  it('keeps both forms inside what the display can show', () => {
    // The display has four slots, so a wild value is clamped rather than overflowing the face —
    // and the published text is clamped identically, so the label always matches the display.
    expect(formatReadout(-1e6)).toBe('-999');
    expect(formatReadout(1e6)).toBe(' 999');
    expect(formatSpoken(-1e6)).toBe('-99.9');
    expect(formatSpoken(1e6)).toBe('99.9');
  });
});
