import test from 'node:test';
import assert from 'node:assert/strict';
import {ScheduledSend} from '../scheduled-send.mjs';

test('empty queue sleeps and changes rearm only the next send', async t => {
 const delivered = [];
 const queue = new ScheduledSend(':memory:', async id => delivered.push(id));
 t.after(async () => { await queue.stop(); queue.db.close(); });
 queue.start();
 assert.equal(queue.timer, null);
 const later = new Date(Date.now() + 86400000).toISOString();
 const create = conversationID => queue.create({conversationID, identity:'test', title:'test', body:{}, sendAt:later});
 const first = create('first');
 const second = create('second');
 queue.cancel(first.id);
 queue.reschedule(second.id, new Date(Date.now() + 30).toISOString());
 await t.waitFor(() => assert.deepEqual(delivered, ['second']), {timeout:2000});
 assert.equal(queue.timer, null);
 const third = create('third');
 assert.ok(queue.timer);
 queue.cancel(third.id);
 assert.equal(queue.timer, null);
});
