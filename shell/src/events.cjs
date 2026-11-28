'use strict';
// Append-only JSONL event log — envelope-compatible with the Python
// daemon's arbiter.emit (memogarden_sessions/arbiter.py): every record is
// {ts, seq, event, [actor], ...fields}. The drain contract keys dedup on
// (session, seq, ts), so seq must never reset: it continues across shell
// restarts via the custody manifest (the B4 lesson, substrate-translated).
const fs = require('fs');
const path = require('path');

/** epoch seconds, 3 decimals — python round(time.time(), 3) parity */
function nowEpoch() { return Math.round((Date.now() / 1000) * 1000) / 1000; }

/** ISO 8601 UTC with +00:00 suffix — python datetime.isoformat() family */
function nowIso() {
  return new Date().toISOString().replace(/Z$/, '+00:00');
}

class EventLog {
  constructor(sessionDir, startSeq, session, machine) {
    this.file = path.join(sessionDir, 'events.jsonl');
    this.seq = startSeq | 0;
    this.session = session;
    this.machine = machine;
    this.fd = fs.openSync(this.file, 'a');
    this.onEmit = null; // optional hook: (seq) => void (manifest seq flush)
  }

  emit(event, fields = {}) {
    this.seq += 1;
    const rec = { ts: nowEpoch(), seq: this.seq, event };
    const { actor, ...rest } = fields;
    if (actor) rec.actor = actor;
    Object.assign(rec, rest);
    fs.writeSync(this.fd, JSON.stringify(rec) + '\n');
    if (this.onEmit) { try { this.onEmit(this.seq); } catch {} }
    return rec;
  }

  pageVisited(fields) { return this.emit('page_visited', fields); }

  close() { try { fs.closeSync(this.fd); } catch {} }
}

module.exports = { EventLog, nowEpoch, nowIso };
