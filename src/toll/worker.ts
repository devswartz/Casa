/** The route search on its own thread, so that a long search never holds up the lights. */
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Roads } from './graph.js';
import { answer, TollError, type Ask } from './engine.js';
import type { Rates } from './price.js';

const dir = (workerData as { dir: string }).dir;
const roads = Roads.open(join(dir, 'graph.bin'), join(dir, 'geo.bin')); const rates = JSON.parse(readFileSync(join(dir, 'rates.json'), 'utf8')) as Rates;
parentPort!.on('message', ({ id, ask }: { id: number; ask: Ask }) => {
  try { parentPort!.postMessage({ id, answer: answer(roads, rates, ask) }); } catch (e) { parentPort!.postMessage({ id, error: String((e as Error)?.message ?? e), status: e instanceof TollError ? e.status : 500 }); }
});
