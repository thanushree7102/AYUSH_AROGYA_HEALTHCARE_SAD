import { useState } from 'react';
import FeedbackBox from './FeedbackBox';

export default function FeedbackMenu() {
  const [open, setOpen] = useState(false);
  return <div style={{ position: 'relative' }}>
    <button type="button" className="ghost" onClick={() => setOpen(!open)}>⭐ Feedback</button>
    {open && <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 999 }} />}
    {open && <div style={{ position: 'absolute', right: 0, top: '110%', width: 320, maxWidth: '90vw', maxHeight: '80vh', overflowY: 'auto', background: '#fff', color: '#222', border: '1px solid #ddd', borderRadius: 8, padding: 6, zIndex: 1000 }}>
      <FeedbackBox />
    </div>}
  </div>;
}
