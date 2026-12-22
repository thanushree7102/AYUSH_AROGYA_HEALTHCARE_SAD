import { useState } from 'react';
import { platform } from '../api/client';

const Q = [
  ['doctor', 'How was the doctor?', ['Friendly', 'Okay', 'Not friendly', "I haven't visited a doctor"]],
  ['booking', 'Was booking an appointment easy?', ['Easy', 'Okay', 'Difficult', "I didn't try"]],
  ['problem', 'Did you face any problem?', ['No problem', 'Login or OTP', 'Appointment', 'Prescription', 'Voice or language', 'Other']]
];

export default function FeedbackBox() {
  const [rating, setRating] = useState(0);
  const [answers, setAnswers] = useState({});
  const [message, setMessage] = useState('');
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const send = async (e) => {
    e.preventDefault();
    if (!rating) return setNote('Please choose a star rating.');
    setBusy(true); setNote('');
    const lines = Q.filter(([k]) => answers[k]).map(([k, q]) => `${q} ${answers[k]}`);
    const full = [...lines, message.trim() && `Comment: ${message.trim()}`].filter(Boolean).join('\n');
    try { await platform.post('/clinical/feedback', { rating, message: full, name }); setDone(true); }
    catch (err) { setNote(err.response?.data?.message || 'Could not send feedback. Please try again.'); }
    finally { setBusy(false); }
  };
  if (done) return <div className="card" style={{ marginTop: 16, textAlign: 'center' }}><strong>Thank you for your feedback!</strong></div>;
  return <form onSubmit={send} className="card" style={{ marginTop: 16 }}>
    <h3>Give feedback</h3>
    <div aria-label="Rating" style={{ fontSize: 28 }}>
      {[1, 2, 3, 4, 5].map(n => <button key={n} type="button" className="linkbtn" onClick={() => setRating(n)} aria-label={`${n} star`} style={{ fontSize: 28, color: n <= rating ? '#f5a623' : '#bbb' }}>★</button>)}
    </div>
    {Q.map(([k, q, options]) => <div className="field" key={k}>
      <label htmlFor={`fb-${k}`}>{q}</label>
      <select id={`fb-${k}`} value={answers[k] || ''} onChange={e => setAnswers({ ...answers, [k]: e.target.value })}>
        <option value="">Choose one</option>
        {options.map(o => <option key={o}>{o}</option>)}
      </select>
    </div>)}
    <div className="field"><label htmlFor="fb-msg">Anything else? (optional)</label><textarea id="fb-msg" rows="3" maxLength="800" value={message} onChange={e => setMessage(e.target.value)} /></div>
    <div className="field"><label htmlFor="fb-name">Your name (optional)</label><input id="fb-name" maxLength="80" value={name} onChange={e => setName(e.target.value)} /></div>
    {note && <div className="banner err" role="alert">{note}</div>}
    <button type="submit" disabled={busy}>{busy ? 'Sending...' : 'Send feedback'}</button>
  </form>;
}
