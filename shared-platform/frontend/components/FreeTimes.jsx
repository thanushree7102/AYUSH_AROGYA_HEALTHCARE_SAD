import { useEffect, useState } from 'react';
import { platform } from '../api/client';

const DAYS = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const clean = (s) => ({ dayOfWeek: s.dayOfWeek || s.dayofweek, startTime: String(s.startTime || s.starttime).slice(0,5), endTime: String(s.endTime || s.endtime).slice(0,5), mode: s.mode || null });

const label = (t) => { const h = Number(t.slice(0,2)); return `${h % 12 || 12}:${t.slice(3,5)} ${h < 12 ? 'AM' : 'PM'}`; };
const TIMES = Array.from({ length: 33 }, (_, i) => `${String(6 + Math.floor(i / 2)).padStart(2,'0')}:${i % 2 ? '30' : '00'}`);
const options = TIMES.map(t => <option key={t} value={t}>{label(t)}</option>);

export default function FreeTimes({ doctorId }) {
  const url = `/doctors/${encodeURIComponent(doctorId)}/availability`;
  const [slots, setSlots] = useState(null);
  const [day, setDay] = useState('Monday');
  const [from, setFrom] = useState('16:00');
  const [to, setTo] = useState('18:00');
  const [note, setNote] = useState('');
  useEffect(() => { platform.get(url).then(r => setSlots(r.data.map(clean))).catch(() => setNote('Could not load your free times.')); }, [url]);
  const save = async (next) => {
    try { await platform.put(url, { slots: next }); setSlots(next); setNote('Saved.'); }
    catch (e) { setNote(e.response?.data?.message || 'Could not save.'); }
  };
  return <div className="card">
    <h3>My free times (every week)</h3>
    {(slots || []).map((s, i) => <p key={i}>{s.dayOfWeek}: {label(s.startTime)} to {label(s.endTime)} <button type="button" className="secondary" onClick={() => save(slots.filter((_, j) => j !== i))}>Remove</button></p>)}
    <div className="row" style={{gap:8,flexWrap:'wrap'}}>
      <select value={day} onChange={e => setDay(e.target.value)}>{DAYS.map(x => <option key={x}>{x}</option>)}</select>
      <select value={from} onChange={e => setFrom(e.target.value)}>{options}</select>
      <select value={to} onChange={e => setTo(e.target.value)}>{options}</select>
      <button type="button" disabled={!slots} onClick={() => save([...slots, { dayOfWeek: day, startTime: from, endTime: to, mode: null }])}>Add</button>
    </div>
    {note && <p className="muted">{note}</p>}
  </div>;
}
