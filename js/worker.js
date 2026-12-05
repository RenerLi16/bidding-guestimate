// Runs the sampler off the main thread so the page stays responsive while you type.
import { DATA } from './data.js?v=202612052003';
import { prepare, sample } from './engine.js?v=202612052003';

const model = prepare(DATA);
self.onmessage = (e) => {
  const { id, clues, settings, seeds, more } = e.data;
  try {
    const t0 = performance.now();
    const res = sample(model, clues, settings, { chains: 6, burn: 20000, steps: 60000, seeds, ...(more || {}) });
    self.postMessage({ id, ok: true, res, ms: Math.round(performance.now() - t0) });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
