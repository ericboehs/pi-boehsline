import test from 'node:test';
import assert from 'node:assert/strict';
import * as owner from '../extensions/opt-in/botsun-owner/events.ts';

const features = new Set(['resident_children']);
test('resident parent defaults to the local host', () => {
  assert.deepEqual(owner.residentParent(features, 'Earl', 'Devbox.local'), {name: 'Earl', host: 'devbox'});
});
test('resident parent shortens a LAN hostname', () => {
  assert.deepEqual(owner.residentParent(features, 'Earl', 'MacBook-Pro-2.lan'), {name: 'Earl', host: 'macbook-pro-2'});
});
test('resident parent normalizes and trims invalid hostname runs', () => {
  assert.deepEqual(owner.residentParent(features, 'Earl', '_Dev__Box_.lan'), {name: 'Earl', host: 'dev-box'});
});
test('resident parent can name another host', () => {
  assert.deepEqual(owner.residentParent(features, 'Earl@e14', 'gfew'), {name: 'Earl', host: 'e14'});
  assert.deepEqual(owner.residentParent(features, 'Earl@E14.local', 'gfew'), {name: 'Earl', host: 'e14'});
});
test('older hosts get no resident parent', () => {
  assert.equal(owner.residentParent(new Set(['model_pages']), 'Earl'), undefined);
});
test('unset parent sends nothing', () => {
  assert.equal(owner.residentParent(features, ''), undefined);
});
