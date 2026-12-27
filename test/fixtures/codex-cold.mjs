import { mkdirSync } from 'node:fs';
import { announcedCodexReset, refreshAnnouncement } from '../../extensions/provider-usage/codex-reset.ts';

mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
let calls = 0;
globalThis.fetch = async () => {
  calls++;
  await new Promise(resolve => setTimeout(resolve, 100));
  return Response.json({ data: { scheduled_reset: {
    status: 'scheduled', reset_type: 'regular', scheduled_for: '2026-12-28T00:00:00Z',
  } } });
};
Date.now = () => Date.parse('2026-12-27T01:35:00Z');
process.once('message', async () => {
  await refreshAnnouncement();
  const reset = announcedCodexReset({ windows: [{ label: 'week', resets_at: '2027-01-02T22:23:00Z' }] }, 'fake', Date.now());
  process.send({ calls, reset });
});
process.send('ready');
