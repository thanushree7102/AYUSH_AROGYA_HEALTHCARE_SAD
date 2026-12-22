import { Link, useNavigate } from 'react-router-dom';
import { useLang } from '../i18n';
import { clearSession, getSession } from '../utils/session';
import LangSwitch from './LangSwitch';
import FeedbackMenu from './FeedbackMenu';
import NotificationBell from './NotificationBell';

export default function TopBar() {
  const nav = useNavigate();
  const { t } = useLang();
  const s = getSession();
  return (
    <header className="topbar">
      <div className="brand"><Link to="/" style={{ color: 'inherit', textDecoration: 'none' }}>🌿 {t('AYUSH Siddha Health Record')}</Link></div>
      <div className="who">
        <LangSwitch />
        <FeedbackMenu />
        <Link to="/assistant" className="toplink">🗣️ {t('Speak & translate')}</Link>
        {s && (
          <>
            {(s.role === 'patient' || s.role === 'practitioner') && <NotificationBell />}
            <Link to="/me" className="toplink">{s.name}{s.healthId ? ` · ${s.healthId}` : ''}</Link>
            <button type="button" className="ghost" onClick={() => { clearSession(); nav('/'); }}>{t('Sign out')}</button>
          </>
        )}
      </div>
    </header>
  );
}
