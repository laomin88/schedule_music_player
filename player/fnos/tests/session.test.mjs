import test from 'node:test';
import assert from 'node:assert/strict';
import { switchTarget } from '../ui/session.mjs';

// The switch adapter receives no player, control route or queue, so showing the
// NAS board cannot pause, resume, skip, copy or replace either side.
test('本机/NAS 切换只改变可见界面，不产生任何播放副作用', () => {
  const calls = [];
  const context = {
    background: false,
    setBackground: value => calls.push(['background', value]),
    close: () => calls.push(['close']),
  };
  assert.equal(switchTarget(true, context), true);
  assert.deepEqual(calls, [['close'], ['background', true]]);

  calls.length = 0;
  context.background = true;
  assert.equal(switchTarget(true, context), false);
  assert.deepEqual(calls, []);

  assert.equal(switchTarget(false, context), true);
  assert.deepEqual(calls, [['close'], ['background', false]]);
});
