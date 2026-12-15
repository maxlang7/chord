import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const error = (message, status = 400) => Object.assign(new Error(message), {status});

function futureTime(value) {
 const timestamp = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ? Date.parse(value) : NaN;
 if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
  throw error('Choose a future send time with a time zone.');
 }
 return timestamp;
}

export class ScheduledSend {
 constructor(filename, deliver) {
  this.db = new DatabaseSync(filename);
  this.deliver = deliver;
  this.db.exec(`
   PRAGMA journal_mode=WAL;
   PRAGMA busy_timeout=3000;
   PRAGMA secure_delete=ON;
   CREATE TABLE IF NOT EXISTS scheduled_send (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    identity TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    upload TEXT,
    send_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    sender_pid INTEGER,
    error TEXT
   );
   CREATE INDEX IF NOT EXISTS scheduled_send_due ON scheduled_send(state, send_at);
  `);
 }

 list() {
  this.recoverInterrupted();
  return this.db.prepare(`
   SELECT id, conversation_id AS conversationID, title, send_at, state, error,
    json_extract(body, '$.text') AS text,
    json_extract(body, '$.to') AS recipient,
    json_extract(body, '$.subject') AS subject,
    json_extract(upload, '$.fileName') AS attachment
   FROM scheduled_send WHERE state IN ('queued','sending','failed') ORDER BY send_at, id
  `).all().map(({send_at, ...row}) => ({...row, sendAt: new Date(send_at).toISOString()}));
 }

 findRequest(id) {
  const row = this.db.prepare('SELECT send_at FROM scheduled_send WHERE id=?').get(id);
  return row && {id, sendAt: new Date(row.send_at).toISOString()};
 }

 create({conversationID, identity, title, body, upload, sendAt, requestID}) {
  const timestamp = futureTime(sendAt);
  const id = requestID ?? randomUUID();
  this.db.prepare(`
   INSERT INTO scheduled_send (id, conversation_id, identity, title, body, upload, send_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(id) DO NOTHING
  `).run(id, conversationID, identity, title, JSON.stringify(body), upload ? JSON.stringify(upload) : null, timestamp);
  this.scheduleNext();
  return this.findRequest(id);
 }

 reschedule(id, sendAt) {
  const timestamp = futureTime(sendAt);
  const result = this.db.prepare(`
   UPDATE scheduled_send SET send_at=?, state='queued', error=NULL, sender_pid=NULL
   WHERE id=? AND state IN ('queued','failed')
  `).run(timestamp, id);
  this.checkChange(id, result);
  this.scheduleNext();
  return {id, sendAt: new Date(timestamp).toISOString()};
 }

 cancel(id) {
  this.checkChange(id, this.finish(id, 'canceled', 'queued', 'failed'));
  this.scheduleNext();
  return {id};
 }

 checkChange(id, result) {
  if (result.changes) return;
  const row = this.db.prepare('SELECT state FROM scheduled_send WHERE id=?').get(id);
  throw row?.state === 'sending' ? error('This message is already being sent.', 409) : error('Scheduled message not found.', 404);
 }

 // Retain only the ID and timestamp as a receipt for a repeated create request.
 finish(id, state, previous, alternative = previous) {
  return this.db.prepare(`
   UPDATE scheduled_send SET state=?, conversation_id='', identity='', title='', body='{}',
    upload=NULL, sender_pid=NULL, error=NULL WHERE id=? AND state IN (?, ?)
  `).run(state, id, previous, alternative);
 }

 recoverInterrupted() {
  for (const {sender_pid} of this.db.prepare("SELECT DISTINCT sender_pid FROM scheduled_send WHERE state='sending'").all()) {
   try {
    process.kill(sender_pid, 0);
   } catch (err) {
    if (err.code === 'EPERM') continue;
    if (err.code !== 'ESRCH') throw err;
    this.db.prepare(`
     UPDATE scheduled_send SET state='failed', error=?, sender_pid=NULL WHERE sender_pid=? AND state='sending'
    `).run('Chord stopped during sending. Check the conversation before scheduling this message again.', sender_pid);
   }
  }
 }

 async sendDue() {
  const row = this.db.prepare(`
   UPDATE scheduled_send SET state='sending', sender_pid=?
   WHERE id=(SELECT id FROM scheduled_send WHERE state='queued' AND send_at<=? ORDER BY send_at, id LIMIT 1)
   RETURNING *
  `).get(process.pid, Date.now());
  if (!row) return;
  try {
   await this.deliver(row.conversation_id, row.identity, JSON.parse(row.body), JSON.parse(row.upload));
  } catch (err) {
   this.db.prepare("UPDATE scheduled_send SET state='failed', error=?, sender_pid=NULL WHERE id=?")
    .run(err?.message || String(err), row.id);
   return;
  }
  this.finish(row.id, 'sent', 'sending');
 }

 start() {
  this.recoverInterrupted();
  this.running = true;
  this.scheduleNext();
 }

 scheduleNext() {
  if (!this.running || this.work) return;
  clearTimeout(this.timer);
  this.timer = null;
  let delay;
  try {
   const next = this.db.prepare("SELECT send_at FROM scheduled_send WHERE state='queued' ORDER BY send_at LIMIT 1").get();
   if (!next) return;
   // Recheck wall time after suspend and keep long waits within Node's timer range.
   delay = Math.min(60_000, Math.max(0, next.send_at - Date.now()));
  } catch (err) {
   console.error('Scheduled send queue:', err.message);
   delay = 1000;
  }
  this.timer = setTimeout(() => {
   this.work = this.sendDue().catch(err => {
    console.error('Scheduled send queue:', err.message);
    return new Promise(resolve => setTimeout(resolve, 1000));
   }).finally(() => {
    this.work = null;
    this.scheduleNext();
   });
  }, delay).unref();
 }

 async stop() {
  this.running = false;
  clearTimeout(this.timer);
  await this.work;
 }
}
