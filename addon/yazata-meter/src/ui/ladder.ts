/**
 * The peak display: a digital LED ladder and a classic orange 7-segment readout.
 *
 * Both are SVG, so they scale without a font dependency and the segments can glow properly.
 * Updates are kept to a minimum on purpose (docs/DRAWING.md): the ladder only touches the LEDs
 * whose state actually changed, and the readout only writes text when the string changes, which
 * is what keeps a panel redrawing at playback rate from pinning LUNA's web view.
 */

/** Ladder thresholds in dBFS, bottom segment first: 12 LEDs at 3 dB steps to +3. */
export const LADDER_THRESHOLDS = [-30, -27, -24, -21, -18, -15, -12, -9, -6, -3, 0, 3];

/** Ladder geometry in SVG units. Tall and narrow, so it fills its column without letterboxing. */
const LADDER_GEOMETRY = { width: 34, height: 300, segmentHeight: 19, gap: 5 };
// Dim and lit colours per LED. The dim values are deliberately close to the panel's own dark grey:
// an unlit lens should still be visible as a lens, but not read as lit — at the top of a peak
// ladder a bright-looking red reads as clipping, which is the one thing it must never suggest.
const LED_COLOURS = { green: ['#0f2a16', '#3ee06a'], amber: ['#2b2007', '#ffb020'], red: ['#2a0b09', '#ff3b30'] };

function colourFor(threshold: number): keyof typeof LED_COLOURS {
  if (threshold >= 0) return 'red';
  if (threshold >= -9) return 'amber';
  return 'green';
}

export interface LedLadder {
  element: SVGSVGElement;
  /** Light every segment at or below `dbfs`. */
  setLevel(dbfs: number): void;
}

export function createLedLadder(): LedLadder {
  const { width, height, segmentHeight, gap } = LADDER_GEOMETRY;
  const count = LADDER_THRESHOLDS.length;
  const pitch = segmentHeight + gap;
  const top = height - segmentHeight;

  const labels = [-24, -12, 0]
    .map((threshold) => {
      const index = LADDER_THRESHOLDS.indexOf(threshold);
      if (index < 0) return '';
      const y = top - index * pitch + segmentHeight / 2 + 4;
      return `<text class="ladder-label" x="${width + 5}" y="${y.toFixed(1)}" text-anchor="start">${threshold}</text>`;
    })
    .join('');

  const rects = LADDER_THRESHOLDS.map((threshold, index) => {
    const [dim, bright] = LED_COLOURS[colourFor(threshold)];
    const y = top - index * pitch;
    return (
      `<rect class="led-dim" x="0" y="${y}" width="${width}" height="${segmentHeight}" rx="3" fill="${dim}"/>` +
      `<rect class="led" data-index="${index}" x="0" y="${y}" width="${width}" height="${segmentHeight}" rx="3"` +
      ` fill="${bright}" opacity="0.12"/>`
    );
  }).join('');

  const markup = `
<svg class="ladder" viewBox="0 0 ${width + 26} ${height}" preserveAspectRatio="xMidYMid meet" role="img"
     aria-label="Peak level, LED ladder" data-thresholds="${LADDER_THRESHOLDS.join(',')}">
  <g class="leds">${rects}</g>
  <g class="ladder-labels">${labels}</g>
</svg>`.trim();

  const template = document.createElement('template');
  template.innerHTML = markup;
  const element = template.content.firstElementChild as SVGSVGElement;
  const leds = Array.from(element.querySelectorAll<SVGRectElement>('.led'));
  const lit: boolean[] = leds.map(() => false);

  return {
    element,
    setLevel(dbfs: number): void {
      const level = Number.isFinite(dbfs) ? dbfs : Number.NEGATIVE_INFINITY;
      for (let index = 0; index < leds.length; index += 1) {
        const shouldLight = level >= (LADDER_THRESHOLDS[index] ?? Number.POSITIVE_INFINITY);
        if (shouldLight === lit[index]) continue; // nothing to repaint
        lit[index] = shouldLight;
        const led = leds[index];
        if (led) led.setAttribute('opacity', shouldLight ? '1' : '0.12');
      }
    },
  };
}

// ---- the 7-segment readout ------------------------------------------------------------------

/** Segment maps: a top, b top-right, c bottom-right, d bottom, e bottom-left, f top-left, g middle. */
const GLYPHS: Record<string, string> = {
  '0': 'abcdef',
  '1': 'bc',
  '2': 'abged',
  '3': 'abgcd',
  '4': 'fgbc',
  '5': 'afgcd',
  '6': 'afgedc',
  '7': 'abc',
  '8': 'abcdefg',
  '9': 'abfgcd',
  '-': 'g',
  ' ': '',
};

const CELL = { width: 30, height: 56, gap: 7, stroke: 6 };

export interface SevenSegDisplay {
  element: SVGSVGElement;
  /**
   * Show a level as `-18.4` / ` 6.0`; a non-finite value shows dashes. `unit` names what the
   * number is — dBFS for the live peak, dBTP for a measured true peak — and is used for the
   * accessibility label, because the two must never be confused.
   */
  setValue(dbfs: number, unit?: 'dBFS' | 'dBTP'): void;
}

/** Formats a level into exactly four glyph slots: sign, tens, units+dot, tenths. */
export function formatReadout(dbfs: number): string {
  if (!Number.isFinite(dbfs)) return '- --';
  const clamped = Math.max(-99.9, Math.min(99.9, dbfs));
  const sign = clamped < 0 ? '-' : ' ';
  const magnitude = Math.abs(clamped).toFixed(1);
  const [whole = '0', tenths = '0'] = magnitude.split('.');
  const padded = whole.padStart(2, ' ');
  return `${sign}${padded[0] ?? ' '}${padded[1] ?? '0'}${tenths}`;
}

/**
 * The same reading as text with the decimal point in it: `-16.6`, not the four glyph slots
 * `-166` that draw the display. This is what goes in the accessibility label and the data
 * attribute, because those are read as numbers by people and by anything checking the panel.
 *
 * Clamped to the same range as [`formatReadout`] on purpose: the label must say what the display
 * shows, not what the raw number was.
 */
export function formatSpoken(dbfs: number): string {
  if (!Number.isFinite(dbfs)) return '';
  return Math.max(-99.9, Math.min(99.9, dbfs)).toFixed(1);
}

export function createSevenSegDisplay(cells = 4): SevenSegDisplay {
  const { width, height, gap, stroke } = CELL;
  const totalWidth = cells * width + (cells - 1) * gap + 12;

  const segmentsOf = (index: number, layerClass: string): string => {
    const x = index * (width + gap);
    const x0 = x + stroke;
    const x1 = x + width - stroke;
    const y0 = stroke;
    const y1 = height - stroke;
    const ym = height / 2;
    const line = (name: string, ax: number, ay: number, bx: number, by: number): string =>
      `<line class="${layerClass}" data-seg="${name}" data-cell="${index}" x1="${ax}" y1="${ay}" x2="${bx}" y2="${by}"/>`;
    return [
      line('a', x0, y0, x1, y0),
      line('b', x1, y0, x1, ym),
      line('c', x1, ym, x1, y1),
      line('d', x0, y1, x1, y1),
      line('e', x0, ym, x0, y1),
      line('f', x0, y0, x0, ym),
      line('g', x0, ym, x1, ym),
    ].join('');
  };

  // Two layers: every segment is always drawn faintly (an unlit LED still shows on the panel),
  // and the lit layer on top carries the glow. The glow must not sit on the dark layer, or an
  // idle display glows like it is showing something.
  const dimLayer = Array.from({ length: cells }, (_, index) => segmentsOf(index, 'seg seg-dim')).join('');
  const litLayer = Array.from({ length: cells }, (_, index) => segmentsOf(index, 'seg seg-lit')).join('');
  // The decimal point sits between the third and fourth cells.
  const dotX = 3 * (width + gap) - gap / 2 - 3;
  const dimDot = `<circle class="dot dot-dim" cx="${dotX}" cy="${height - 6}" r="3.5"/>`;
  const litDot = `<circle class="dot dot-lit" cx="${dotX}" cy="${height - 6}" r="3.5"/>`;

  const markup = `
<svg class="readout" viewBox="0 0 ${totalWidth} ${height + 4}" preserveAspectRatio="xMidYMid meet"
     role="img" aria-label="Held peak level">
  <g class="seg-layers dim">${dimLayer}${dimDot}</g>
  <g class="seg-layers lit">${litLayer}${litDot}</g>
</svg>`.trim();

  const template = document.createElement('template');
  template.innerHTML = markup;
  const element = template.content.firstElementChild as SVGSVGElement;
  const byCell = new Map<number, Map<string, SVGLineElement>>();
  for (const line of Array.from(element.querySelectorAll<SVGLineElement>('.seg-lit'))) {
    const cell = Number(line.dataset.cell);
    const name = line.dataset.seg ?? '';
    if (!byCell.has(cell)) byCell.set(cell, new Map());
    byCell.get(cell)?.set(name, line);
  }
  const dotElement = element.querySelector<SVGCircleElement>('.dot-lit');
  let lastText = '';

  return {
    element,
    setValue(dbfs: number, unit: 'dBFS' | 'dBTP' = 'dBFS'): void {
      const text = formatReadout(dbfs);
      if (text === lastText) return; // a rewrite that changes nothing can still repaint
      lastText = text;

      for (let index = 0; index < cells; index += 1) {
        const glyph = text[index] ?? ' ';
        const wanted = glyph === '-' ? 'g' : (GLYPHS[glyph] ?? '');
        const map = byCell.get(index);
        if (!map) continue;
        for (const [name, line] of map) {
          line.classList.toggle('on', wanted.includes(name));
        }
      }
      // The point is shown for the last cell's decimal: "-18.4" carries it, "-18 " does not.
      const showsPoint = /\d$/.test(text) && text.length === 4;
      dotElement?.classList.toggle('on', showsPoint);

      // The value also goes on the SVG as an accessibility label: a screen reader gets the
      // number and its unit, and so does anything checking the panel against the engine. Note
      // `text` is glyph slots (the point is a separate element), so a number is formatted here
      // rather than reusing it — "-16.6" must not be published as "-166".
      const spoken = formatSpoken(dbfs);
      element.setAttribute('aria-label', spoken ? `Held peak ${spoken} ${unit}` : 'Held peak: none');
      element.dataset.value = spoken;
      element.dataset.unit = unit;
    },
  };
}
