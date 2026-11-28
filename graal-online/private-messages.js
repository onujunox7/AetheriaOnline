'use strict';

const MAX_ID = 9223372036854775807n;
function messageId(value, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  const text = String(value);
  if (!/^[1-9][0-9]{0,18}$/.test(text) || BigInt(text) > MAX_ID) throw Error('invalid_message_id');
  return text;
}
const query = (client, text, values = []) => client.query({ text, values, query_timeout: 10000 });

class PrivateMessages {
  constructor(pool) { this.pool = pool; }

  async init() {
    await query(this.pool, `CREATE TABLE IF NOT EXISTS graal_pm_mailboxes (
      account_id TEXT PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 0
    )`);
    await query(this.pool, `CREATE TABLE IF NOT EXISTS graal_private_messages (
      id BIGSERIAL PRIMARY KEY,
      sender_acc TEXT NOT NULL, recipient_acc TEXT NOT NULL, request_id TEXT NOT NULL,
      sender_name TEXT NOT NULL, recipient_name TEXT NOT NULL, body TEXT NOT NULL,
      sender_appearance JSONB NOT NULL DEFAULT '{}', recipient_appearance JSONB NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL, read_at BIGINT,
      UNIQUE(sender_acc, request_id),
      CHECK(sender_acc <> recipient_acc), CHECK(char_length(body) BETWEEN 1 AND 200)
    )`);
    await query(this.pool, 'CREATE INDEX IF NOT EXISTS graal_pm_sent ON graal_private_messages(sender_acc,id DESC)');
    await query(this.pool, 'CREATE INDEX IF NOT EXISTS graal_pm_received ON graal_private_messages(recipient_acc,id DESC)');
    await query(this.pool, 'CREATE INDEX IF NOT EXISTS graal_pm_unread ON graal_private_messages(recipient_acc,sender_acc,id) WHERE read_at IS NULL');
  }

  async transaction(action) {
    const client = await this.pool.connect();
    try {
      await query(client, 'BEGIN');
      await query(client, "SET LOCAL lock_timeout = '5s'");
      await query(client, "SET LOCAL statement_timeout = '10s'");
      const result = await action(client);
      await query(client, 'COMMIT');
      return result;
    } catch (error) {
      try { await query(client, 'ROLLBACK'); } catch { }
      throw error;
    } finally { client.release(); }
  }

  async append(message, authorized = () => true) {
    const { from, to, requestId, body, senderName, recipientName, senderAppearance = {}, recipientAppearance = {} } = message;
    if (from === to || !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId) || !body || [...body].length > 200) throw Error('invalid_message');
    return this.transaction(async client => {
      const accounts = [from, to].sort();
      await query(client, 'INSERT INTO graal_pm_mailboxes(account_id) VALUES($1),($2) ON CONFLICT DO NOTHING', accounts);
      await query(client, 'SELECT account_id FROM graal_pm_mailboxes WHERE account_id=ANY($1::text[]) ORDER BY account_id FOR UPDATE', [accounts]);
      if (!authorized()) throw Error('session_changed');
      const result = await query(client, `INSERT INTO graal_private_messages
        (sender_acc,recipient_acc,request_id,sender_name,recipient_name,body,created_at,sender_appearance,recipient_appearance)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) ON CONFLICT(sender_acc,request_id) DO NOTHING RETURNING *`,
      [from, to, requestId, senderName, recipientName, body, Date.now(), JSON.stringify(senderAppearance), JSON.stringify(recipientAppearance)]);
      let row = result.rows[0];
      if (!row) {
        row = (await query(client, 'SELECT * FROM graal_private_messages WHERE sender_acc=$1 AND request_id=$2', [from, requestId])).rows[0];
        if (!row || row.recipient_acc !== to || row.body !== body) throw Error('request_conflict');
      } else {
        await query(client, 'UPDATE graal_pm_mailboxes SET revision=revision+1 WHERE account_id=ANY($1::text[])', [accounts]);
      }
      if (!authorized()) throw Error('session_changed');
      return row;
    });
  }

  async state(account, before) {
    const cursor = messageId(before, true);
    const result = await query(this.pool, `WITH relevant AS (
      SELECT *, CASE WHEN sender_acc=$1 THEN recipient_acc ELSE sender_acc END AS peer,
        CASE WHEN sender_acc=$1 THEN recipient_name ELSE sender_name END AS peer_name,
        CASE WHEN sender_acc=$1 THEN recipient_appearance ELSE sender_appearance END AS peer_appearance
      FROM graal_private_messages WHERE sender_acc=$1 OR recipient_acc=$1
    ), threads AS (
      SELECT peer,MAX(id) AS last_id,MAX(created_at) AS last_at,
        COUNT(*) FILTER(WHERE recipient_acc=$1 AND read_at IS NULL)::int AS unread
      FROM relevant GROUP BY peer
    ), page AS (
      SELECT threads.*,relevant.peer_name,relevant.peer_appearance FROM threads JOIN relevant ON relevant.id=threads.last_id
      WHERE ($2::bigint IS NULL OR threads.last_id<$2::bigint) ORDER BY threads.last_id DESC LIMIT 101
    )
    SELECT COALESCE((SELECT revision FROM graal_pm_mailboxes WHERE account_id=$1),0)::text AS revision,
      (SELECT COUNT(*)::int FROM relevant WHERE recipient_acc=$1 AND read_at IS NULL) AS total,
      (SELECT json_build_object('peer',sender_acc,'nm',sender_name,'appearance',sender_appearance,'at',created_at)
        FROM relevant WHERE recipient_acc=$1 AND read_at IS NULL ORDER BY id DESC LIMIT 1) AS notice,
      COALESCE((SELECT json_agg(json_build_object('peer',peer,'nm',peer_name,'appearance',peer_appearance,'last_id',last_id::text,'last_at',last_at,'unread',unread) ORDER BY last_id DESC) FROM page),'[]'::json) AS threads`,
    [account, cursor]);
    const row = result.rows[0];
    const more = row.threads.length > 100;
    row.threads = row.threads.slice(0, 100);
    row.next = more ? row.threads.at(-1).last_id : '';
    return row;
  }

  async history(account, peer, before) {
    const cursor = messageId(before, true);
    const result = await query(this.pool, `SELECT * FROM graal_private_messages
      WHERE ((sender_acc=$1 AND recipient_acc=$2) OR (sender_acc=$2 AND recipient_acc=$1))
      AND ($3::bigint IS NULL OR id<$3::bigint) ORDER BY id DESC LIMIT 41`, [account, peer, cursor]);
    const more = result.rows.length > 40;
    const rows = result.rows.slice(0, 40).reverse();
    return { rows, next: more ? String(rows[0].id) : '' };
  }

  async markRead(account, peer, through, authorized = () => true) {
    const cursor = messageId(through);
    await this.transaction(async client => {
      await query(client, 'INSERT INTO graal_pm_mailboxes(account_id) VALUES($1) ON CONFLICT DO NOTHING', [account]);
      await query(client, 'SELECT account_id FROM graal_pm_mailboxes WHERE account_id=$1 FOR UPDATE', [account]);
      if (!authorized()) throw Error('session_changed');
      const changed = await query(client, `UPDATE graal_private_messages SET read_at=$4
        WHERE recipient_acc=$1 AND sender_acc=$2 AND id<=$3::bigint AND read_at IS NULL`, [account, peer, cursor, Date.now()]);
      if (changed.rowCount) await query(client, 'UPDATE graal_pm_mailboxes SET revision=revision+1 WHERE account_id=$1', [account]);
      if (!authorized()) throw Error('session_changed');
    });
  }

  async peers(account) {
    const result = await query(this.pool, `SELECT DISTINCT CASE WHEN sender_acc=$1 THEN recipient_acc ELSE sender_acc END AS peer
      FROM graal_private_messages WHERE sender_acc=$1 OR recipient_acc=$1`, [account]);
    return result.rows.map(row => row.peer);
  }
}

module.exports = { PrivateMessages, messageId };
