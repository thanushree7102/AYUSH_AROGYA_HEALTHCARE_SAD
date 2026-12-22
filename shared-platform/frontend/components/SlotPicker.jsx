import { useEffect, useState } from 'react';
import { platform } from '../api/client';

const NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const pad = (n) => String(n).padStart(2, '0');
const mins = (t) => Number(t.slice(0,2)) * 60 + Number(t.slice(3,5));

export default function SlotPicker({ doctorId, duration, value, onChange }) {
  const [times, setTimes] = useState([]);
  const [note, setNote] = useState('Choose a doctor first.');
  useEffect(() => {
    onChange(''); setTimes([]);
    if (!doctorId) { setNote('Choose a doctor first.'); return; }
    let stale = false;
    setNote('Loading free times...');
    const id = encodeURIComponent(doctorId);
    Promise.all([platform.get(`/doctors/${id}/availability`), platform.get(`/clinical/doctors/${id}/booked`)]).then(([a, b]) => {
      if (stale) return;
      const taken = b.data.map(x => [new Date(x.at).getTime(), new Date(x.at).getTime() + x.minutes * 60000]);
      const found = new Map();
      for (let i = 0; i < 14; i++) {
        const d = new Date(); d.setDate(d.getDate() + i);
        const date = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
        for (const s of a.data) {
          if ((s.dayOfWeek || s.dayofweek) !== NAMES[d.getDay()]) continue;
          const end = mins(String(s.endTime || s.endtime));
          for (let m = mins(String(s.startTime || s.starttime)); m + Number(duration) <= end; m += 30) {
            const v = `${date}T${pad(Math.floor(m/60))}:${pad(m%60)}`;
            const start = new Date(v).getTime();
            const stop = start + Number(duration) * 60000;
            if (start > Date.now() && !taken.some(([x, y]) => start < y && x < stop)) found.set(v, start);
          }
        }
      }
      const list = [...found.keys()].sort();
      setTimes(list);
      setNote(list.length ? '' : 'No free times in the next 14 days.');
    }).catch(() => { if (!stale) setNote('Could not load free times.'); });
    return () => { stale = true; };
  }, [doctorId, duration, onChange]);
  return <div>
    <div className="row" style={{gap:8,flexWrap:'wrap'}}>
      {times.map(v => <button type="button" key={v} className={v === value ? '' : 'secondary'} onClick={() => onChange(v)}>{new Date(v).toLocaleString('en-IN', { weekday:'short', day:'numeric', month:'short', hour:'numeric', minute:'2-digit' })}</button>)}
    </div>
    {note && <small className="muted">{note}</small>}
  </div>;
}
