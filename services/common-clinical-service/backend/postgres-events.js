const crypto = require('crypto');
const security = require('../../../libs/common/security');
const { SERVICES } = require('../../../libs/common/config');
const { query, withTransaction } = require('./postgres');

function createPostgresEvents(source) {
  const BUS = SERVICES.bus.url;
  let flushing = false;

  async function publish(type, subject, data = {}, db = query) {
    const id = crypto.randomUUID();
    const run = typeof db === 'function' ? db : db.query.bind(db);
    await run(
      `INSERT INTO event_outbox(id,type,subject,data,at,sent,attempts)
       VALUES($1,$2,$3,$4,$5,0,0)`,
      [id,type,subject == null ? null : String(subject),JSON.stringify(data),new Date().toISOString()]
    );
    if (db === query) setImmediate(() => void flush());
    return id;
  }

  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      const r = await query(
        `SELECT * FROM event_outbox
         WHERE sent=0 AND attempts<40 ORDER BY at LIMIT 50`
      );
      for (const e of r.rows) {
        try {
          const response = await fetch(`${BUS}/publish`, {
            method: 'POST',
            signal: AbortSignal.timeout(5000),
            headers: {
              'Content-Type': 'application/json',
              'X-Service-Token': security.serviceToken(source)
            },
            body: JSON.stringify({
              id:e.id,type:e.type,source,subject:e.subject,
              data:typeof e.data === 'string' ? JSON.parse(e.data || '{}') : (e.data || {})
            })
          });
          if (!response.ok) throw new Error(`Event Bus answered ${response.status}`);
          await query('UPDATE event_outbox SET sent=1 WHERE id=$1',[e.id]);
        } catch (err) {
          await query(
            'UPDATE event_outbox SET attempts=attempts+1,last_error=$1 WHERE id=$2',
            [String(err.message).slice(0,200),e.id]
          );
          break;
        }
      }
    } catch (err) {
      console.error('[clinical] event flush failed:',err.message);
    } finally {
      flushing = false;
    }
  }

  async function subscribe(name,url,types) {
    for (let i=0;i<60;i++) {
      try {
        const r = await fetch(`${BUS}/subscribe`, {
          method:'POST',
          signal:AbortSignal.timeout(4000),
          headers:{
            'Content-Type':'application/json',
            'X-Service-Token':security.serviceToken(source)
          },
          body:JSON.stringify({name,url,types})
        });
        if (r.ok) return true;
      } catch {}
      await new Promise(resolve => setTimeout(resolve,1000));
    }
    console.error('[clinical] could not register with Event Bus');
    return false;
  }

  function handler(fn) {
    return async (req,res) => {
      const e=req.body || {};
      if (!e.id || !e.type) return res.status(400).json({message:'Invalid event.'});
      try {
        const outcome=await withTransaction(async client => {
          const reservation=await client.query(
            `INSERT INTO processed_events(id,type,at)
             VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id`,
            [e.id,e.type,new Date().toISOString()]
          );
          if (!reservation.rows.length) return 'duplicate';
          await fn(e,client);
          return 'processed';
        });
        return res.json({ok:true,...(outcome==='duplicate'?{duplicate:true}:{})});
      } catch(err) {
        console.error(`[clinical] event ${e.type} failed:`,err.message);
        return res.status(500).json({message:'Event handling failed; the bus will retry.'});
      }
    };
  }

  const timer=setInterval(() => void flush(),2000);
  timer.unref();
  return {publish,flush,subscribe,handler};
}

module.exports={createPostgresEvents};
