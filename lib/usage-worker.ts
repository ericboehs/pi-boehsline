import { Socket } from 'node:net';
import { refresh } from '../extensions/provider-usage/headless.ts';
import { BASETEN_TIMEOUT_MS } from '../extensions/provider-usage/billing.ts';

setTimeout(() => process.exit(3), Math.min(180_000, BASETEN_TIMEOUT_MS + 30_000)).unref();
const pipe = new Socket({ fd: 3, readable: false, writable: true });
// The launcher's deadline is not a cancellation request.
pipe.on('error', () => pipe.destroy());
try {
  await refresh(process.argv[3] === 'true', Number(process.argv[2]), (states, reasons = {}) => {
    if (!pipe.destroyed) pipe.write(JSON.stringify({ states, reasons }) + '\n');
  });
  if (!pipe.destroyed) pipe.end('done\n');
} catch {
  pipe.destroy();
  process.exitCode = 3;
}
