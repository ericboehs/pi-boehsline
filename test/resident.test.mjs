import test from 'node:test';
import assert from 'node:assert/strict';
import * as owner from '../extensions/opt-in/botsun-owner/events.ts';

const features = new Set(['resident_children']);
test('resident parent defaults to the local host', () => {
  assert.deepEqual(owner.residentParent(features, 'Earl', 'Devbox.local'), {name: 'Earl', host: 'devbox'});
});
test('resident parent can name another host', () => {
  assert.deepEqual(owner.residentParent(features, 'Earl@e14', 'gfew'), {name: 'Earl', host: 'e14'});
});
test('older hosts get no resident parent', () => {
  assert.equal(owner.residentParent(new Set(['model_pages']), 'Earl'), undefined);
});
test('unset parent sends nothing', () => {
  assert.equal(owner.residentParent(features, ''), undefined);
});
