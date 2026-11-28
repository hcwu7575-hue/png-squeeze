import { readFileSync, writeFileSync } from 'node:fs';
import { workerData } from 'node:worker_threads';
import { run } from './solve.mjs';

writeFileSync(workerData.output, run(readFileSync(workerData.input)));
