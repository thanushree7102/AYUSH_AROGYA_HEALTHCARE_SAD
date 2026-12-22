import { useEffect, useState } from 'react';
import { platform } from '@shared/api/client';
import CommonClinical from '@clinical/components/CommonClinical';
import { getSession } from '@shared/utils/session';

// Full timeline of the patient: records AND AYUSH assessments from every service, built from events by the Longitudinal Record service.
export default function Timeline() {
  const s = getSession();
  const [items, setItems] = useState(null); const [err, setErr] = useState('');
  useEffect(() => { platform.get(`/patients/${s.healthId}/timeline`).then((r) => setItems(r.data.items)).catch(() => setErr('The timeline is not available right now. Your records below are still shown.')); }, [s.healthId]);
  const [other, setOther] = useState([]); const [otherErr, setOtherErr] = useState('');
  useEffect(() => { platform.get(`/patients/${s.healthId}/other-records`).then((r) => { setOther(r.data.items || []); if (r.data.failed?.length) setOtherErr(`Could not load: ${r.data.failed.join(', ')}`); }).catch(() => setOtherErr('Records from other systems are not available right now.')); }, [s.healthId]);
  return (
    <>
      <div className="card">
        <h3>Everything that happened</h3>
        {err && <div className="banner err">{err}</div>}
        {items && !items.length && <p className="muted">Nothing yet.</p>}
        {(items || []).map((i) => (
          <div key={i.id} className="row" style={{ display: 'block', marginBottom: 8 }}>
            <strong>{(i.occurredAt || '').slice(0, 10)}</strong> · {i.system || 'General'} · {i.title}
            {i.summary && <div className="muted">{i.summary}</div>}
          </div>
        ))}
      </div>
      <div className="card">
        <h3>Other AYUSH systems</h3>
        {otherErr && <div className="banner err">{otherErr}</div>}
        {!otherErr && !other.length && <p className="muted">No records found.</p>}
        {other.map((i) => (
          <div key={`${i.system}-${i.record_id}`} className="row" style={{ display: 'block', marginBottom: 8 }}>
            <strong>{String(i.saved_at || '').slice(0, 10)}</strong> · {i.system} · {i.document_type || 'Record'}
            {(i.diagnosis || i.problem) && <div className="muted">{i.diagnosis || i.problem}</div>}
            {i.instructions && <div className="muted">{i.instructions}</div>}
          </div>
        ))}
      </div>
      <CommonClinical healthId={s.healthId} view="timeline" />
    </>
  );
}
