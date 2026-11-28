import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const input = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(input).sort()) {
  mkdirSync(join(output, id), { recursive: true });
  // Wait for the isolate to exit and release its match buffers before opening
  // the next image. The set uses one compression thread at a time.
  await new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL('./case.mjs', import.meta.url), {
      workerData: { input: join(input, id, 'image.png'), output: join(output, id, 'image.png') },
      resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0) resolve();
      else reject(new Error(`PNG worker exited with code ${code} for ${id}`));
    });
  });
}
