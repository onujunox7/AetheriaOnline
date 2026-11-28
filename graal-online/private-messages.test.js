'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { PrivateMessages } = require('./private-messages');

test('durable PM receipts, unread messages and read cursors survive a new store instance', {
  skip: !process.env.AETHERIA_TEST_DATABASE
}, async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.AETHERIA_TEST_DATABASE, max: 4 });
  const prefix = 'pm-test-' + crypto.randomBytes(8).toString('hex');
  const sender = prefix + '-sender', recipient = prefix + '-recipient';
  const store = new PrivateMessages(pool);
  try {
    await store.init();
    const message = requestId => ({ from: sender, to: recipient, requestId, body: 'Mensagem persistente',
      senderName: 'Sender', recipientName: 'Recipient', senderAppearance: { h: 12, e: { h: 6, hat: 'hat_03' } } });
    const first = await store.append(message(prefix + '-1'));
    const duplicate = await store.append(message(prefix + '-1'));
    assert.equal(String(first.id), String(duplicate.id));
    await Promise.all([store.append(message(prefix + '-2')), store.append(message(prefix + '-3'))]);
    const restarted = new PrivateMessages(pool);
    assert.equal((await restarted.state(recipient)).total, 3);
    const history = await restarted.history(recipient, sender);
    assert.equal(history.rows.length, 3);
    await restarted.markRead(recipient, sender, first.id);
    assert.equal((await restarted.state(recipient)).total, 2);
    const lastSeen = history.rows.at(-1).id;
    await restarted.append(message(prefix + '-4'));
    await restarted.markRead(recipient, sender, lastSeen);
    assert.equal((await restarted.state(recipient)).total, 1);
    assert.equal((await restarted.history(prefix + '-unrelated', sender)).rows.length, 0);
    await assert.rejects(restarted.append(message(prefix + '-blocked'), () => false));
    assert.equal((await restarted.state(recipient)).total, 1);
  } finally {
    await pool.query('DELETE FROM graal_private_messages WHERE sender_acc=ANY($1::text[]) OR recipient_acc=ANY($1::text[])', [[sender, recipient]]);
    await pool.query('DELETE FROM graal_pm_mailboxes WHERE account_id=ANY($1::text[])', [[sender, recipient]]);
    await pool.end();
  }
});
