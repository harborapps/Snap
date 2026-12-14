// Runs training off the main thread so the app stays responsive.
import { train } from './lib/calibrate.js';

self.onmessage = (e) => {
  const { games, target, sampleEvery } = e.data;
  try {
    const result = train(games, { target, sampleEvery, progress: (f, text) => self.postMessage({ type: 'progress', f, text }) });
    self.postMessage({ type: 'done', result });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err?.message || err) });
  }
};
