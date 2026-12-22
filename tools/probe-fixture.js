/**
 * Probe fixture: drives the mock engine's master meter so the panel can be screenshotted working.
 *
 *   npx ua-builder probe http://localhost:8790/ --mock tools/probe-fixture.js --screenshot panel.png
 *
 * Two things this fixture has to get right, both learned the hard way:
 *
 * 1. The mock's meter only accepts a write once the page has subscribed, hence the initial delay.
 * 2. **The mock only emits a push when the value changes.** Pushing the same number repeatedly
 *    delivers exactly one push, after which the page sees a silent engine: the needle correctly
 *    falls to rest and the LEDs go dark while the hold stays latched. A real meter jitters its
 *    value every frame while the transport runs, so this fixture drives a slow ±0.3 dB flicker
 *    around -18 dBFS — the level the default calibration calls 0 VU.
 *
 * The percent values come from the measured scale (docs/gate0-meter-scale.md), so the panel is
 * driven with real engine numbers rather than invented ones.
 */

globalThis.LunaMockSetup = (engine) => {
  engine.addSession('abc', { name: 'Demo', tracks: ['Vocal', 'Bass'] });
  // The mock derives the master bus id from the session uid.
  const meter = '/sessions/abc/buses/master_abc/outputs/main/meters/level';

  // percent for a level, exactly as Gate 0 measured it above -20 dBFS.
  const percentFor = (dbfs) => (33 + dbfs) / 33;
  const ref18 = percentFor(-18);
  const jitter = percentFor(-17.7) - percentFor(-18); // +0.3 dB, enough to be a change

  let timer;
  let pushes = 0;
  let lastAt = 0;
  let lastGap = 0;
  const start = () => {
    const once = () => {
      const now = performance.now();
      if (lastAt) lastGap = Math.round(now - lastAt);
      lastAt = now;
      const value = pushes % 4 === 3 ? ref18 - jitter : ref18;
      engine.setValue(meter, 'level', [value, value]);
      engine.setValue(meter, 'peak', [ref18, ref18]);
      engine.setValue(meter, 'clip', [0, 0]);
      pushes += 1;
      // Report progress in the title so a probe can prove the page was being driven.
      globalThis.document.title = `pushes:${pushes} gap:${lastGap} value:${value.toFixed(6)}`;
    };
    once();
    timer = setInterval(once, 40);
  };
  setTimeout(start, 300);
  globalThis.addEventListener?.('pagehide', () => clearInterval(timer));
};
