import { useEffect, useState } from 'react';
import { platform } from '../api/client';
import { getSession } from '../utils/session';

const when = (v) => new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const text = (n) => n.type === 'booking' ? `New booking: ${n.name || 'Patient'} (${n.healthId}) on ${when(n.scheduledAt)}.`
  : n.type === 'prescription' ? 'Your doctor updated your prescription.'
  : n.status === 'Confirmed' ? `Your appointment on ${when(n.scheduledAt)} was accepted.`
  : `Your appointment on ${when(n.scheduledAt)} was cancelled or declined.`;

export default function NotificationBell() {
  const s = getSession();
  const isDoctor = s?.role === 'practitioner';
  const id = isDoctor ? (s?.code || s?.doctorId || s?.doctorCode) : (s?.healthId || s?.patientId || s?.id);
  const store = `seen-notes-${id}`;
  const [items, setItems] = useState([]);
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(() => { try { return JSON.parse(localStorage.getItem(store)) || []; } catch { return []; } });
  useEffect(() => {
    if (!id) return;
    const load = () => (isDoctor
      ? platform.get(`/clinical/doctors/${encodeURIComponent(id)}/appointments`).then(r => setItems((Array.isArray(r.data) ? r.data : r.data?.appointments || [])
          .filter(a => a.status === 'Booked')
          .sort((x, y) => new Date(y.createdAt) - new Date(x.createdAt))
          .map(a => ({ key: a.appointmentId, type: 'booking', name: a.patientName, healthId: a.healthId || a.patientId, scheduledAt: a.scheduledAt }))))
      : platform.get(`/clinical/patients/${encodeURIComponent(id)}/notifications`).then(r => setItems(r.data))
    ).catch(() => {});
    load();
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [id]);
  const fresh = items.filter(n => !seen.includes(n.key));
  const unread = fresh.length;
  const toggle = () => {
    setOpen(!open);
    if (!open) return;
    const keys = items.map(n => n.key);
    setSeen(keys);
    try { localStorage.setItem(store, JSON.stringify(keys)); } catch {}
  };
  return <div style={{ position: 'relative' }}>
    <button type="button" className="ghost" onClick={toggle} aria-label="Notifications">🔔{unread > 0 && <span style={{ background: '#d32f2f', color: '#fff', borderRadius: 10, padding: '0 6px', marginLeft: 4, fontSize: 12 }}>{unread}</span>}</button>
    {open && <div onClick={toggle} style={{ position: 'fixed', inset: 0, zIndex: 999 }} />}
    {open && <div style={{ position: 'absolute', right: 0, top: '110%', width: 280, maxHeight: 320, overflowY: 'auto', background: '#fff', color: '#222', border: '1px solid #ddd', borderRadius: 8, padding: 10, zIndex: 1000 }}>
      {fresh.length === 0 ? <p>No new notifications.</p> : fresh.map(n => <p key={n.key} style={{ borderBottom: '1px solid #eee', paddingBottom: 6 }}>{text(n)}</p>)}
    </div>}
  </div>;
}
