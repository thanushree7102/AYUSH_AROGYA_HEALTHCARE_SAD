import { useEffect, useState } from 'react';
import { platform } from '../../api/client';
import { getSession } from '../../utils/session';

// Selective sharing: only the doctors the patient ticks can open the record.
export default function Privacy() {
  const s = getSession();
  const [doctors, setDoctors] = useState([]);
  const [selected, setSelected] = useState([]);
  const [status, setStatus] = useState({ state: 'loading' });
  const [days, setDays] = useState('');

  useEffect(() => {
    let active = true;
    platform.get('/doctors')
      .then((d) => { if (active) setDoctors(Array.isArray(d.data) ? d.data : []); })
      .catch((e) => console.error('[Privacy] Doctor list failed:', e.response?.status || e.message));

    platform.get(`/patients/${s.healthId}/consents`)
      .then((p) => {
        if (!active) return;
        setSelected((p.data || []).map((g) => g.doctorId));
        setStatus({ state: 'idle' });
      })
      .catch((e) => {
        if (!active) return;
        console.error('[Privacy] Consent settings failed:', e.response?.status || e.message);
        setStatus({ state: 'error', message: 'Could not load your sharing settings. Existing permissions have not been changed.' });
      });

    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (id) => { setSelected((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])); setStatus({ state: 'idle' }); };
  const save = async () => {
    setStatus({ state: 'saving' });
    try { await platform.post(`/patients/${s.healthId}/consents`, { doctorIds: selected, systems: null, days: days ? Number(days) : null }); setStatus({ state: 'saved' }); }
    catch (e) { setStatus({ state: 'error', message: 'Could not save. Please retry.' }); }
  };

  return (
    <div className="card">
      <h3>Who can see my record</h3>
      <p className="muted">Only the doctors you select can access the AYUSH records you authorize, including Siddha and the other AYUSH systems. You can withdraw sharing at any time.</p>
      {status.state === 'error' && <div className="banner err">{status.message}</div>}
      {status.state === 'saved' && <div className="banner ok">Sharing settings saved.</div>}
      <div className="field"><label>Connected records</label>
        <p className="muted">Selected doctors can access the AYUSH systems covered by your consent.</p></div>
      <div className="field"><label htmlFor="days">For how long?</label>
        <select id="days" value={days} onChange={(e) => setDays(e.target.value)}><option value="">Until I stop sharing</option><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option></select></div>
      <div className="field"><label>Choose doctors</label>
      {status.state === 'loading' && <p className="muted">Loading doctors…</p>}
      {status.state !== 'loading' && doctors.length === 0 && <p className="muted">No approved doctor is available yet.</p>}
      {doctors.map((d) => (
        <label className="check row" key={d.id}>
          <input type="checkbox" checked={selected.includes(d.id)} onChange={() => toggle(d.id)} />
          <span>{d.name} <span className="muted">· {d.system}</span></span>
        </label>
      ))}
      </div>
      <button type="button" onClick={save} disabled={status.state === 'saving' || status.state === 'loading' || status.state === 'error'}>Save</button>
    </div>
  );
}
