const { isMobile } = require('../../libs/common/validate');
const { authenticate } = require('../../libs/common/http');
const security = require('../../libs/common/security');
const { query, withTransaction } = require('./postgres');

const OTP_SHOW = process.env.OTP_SHOW !== '0';

module.exports = function install(v1, c) {
  const {
    now, audit, checkOtp, otpStore,
    issueAccessToken, ACCESS_TTL, SESSION_MAX
  } = c;

  // Send OTP
  v1.post('/auth/otp/send', async (req, res) => {
    try {
      const mobile = String((req.body || {}).mobile || '');

      if (!isMobile(mobile)) {
        return res.status(400).json({
          message: 'Enter a valid 10-digit mobile number.'
        });
      }

      const r = otpStore.issue(mobile);

      if (!r.ok) {
        return res.status(429).json({
          message: r.message,
          wait: r.wait
        });
      }

      console.log(`[OTP] +91 ${mobile} -> ${r.code} (valid 5 minutes)`);

      await audit(req, {
        action: 'OTP_SENT',
        type: 'user',
        reason: 'screen'
      });

      return res.json({
        sent: true,
        via: 'screen',
        expiresIn: r.expiresIn,
        resendIn: r.resendIn,
        ...(OTP_SHOW ? { demoOtp: r.code } : {})
      });
    } catch (e) {
      console.error('OTP send failed:', e.message);
      return res.status(500).json({ message: 'Unable to send OTP.' });
    }
  });

  // Confirm OTP
  v1.post('/auth/otp/confirm', async (req, res) => {
    try {
      const { mobile, otp } = req.body || {};

      if (!isMobile(mobile)) {
        return res.status(400).json({
          message: 'Enter a valid 10-digit mobile number.'
        });
      }

      const result = await checkOtp(mobile, otp);

      if (!result.ok) {
        return res.status(result.status).json({
          message: result.message
        });
      }

      return res.json({ ok: true });
    } catch (e) {
      console.error('OTP confirmation failed:', e.message);
      return res.status(500).json({ message: 'Unable to confirm OTP.' });
    }
  });

  // Logout: revoke the current access-token nonce.
  v1.post('/auth/logout', authenticate, async (req, res) => {
    try {
      const raw = (req.get('Authorization') || '').replace(/^Bearer /i, '');
      const token = security.verify(raw);

      if (token && token.k === 'access') {
        await query(
          `INSERT INTO revoked_tokens
             (nonce, user_id, revoked_at, expires_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (nonce) DO NOTHING`,
          [token.n, token.u, now(), token.exp]
        );
      }

      await audit(req, {
        action: 'LOGOUT',
        type: 'user',
        ref: req.user.userId
      });

      return res.json({ ok: true });
    } catch (e) {
      console.error('Logout failed:', e.message);
      return res.status(500).json({ message: 'Unable to sign out.' });
    }
  });

  // Refresh: revoke old token and issue a new one.
  v1.post('/auth/refresh', authenticate, async (req, res) => {
    try {
      const raw = (req.get('Authorization') || '').replace(/^Bearer /i, '');
      const token = security.verify(raw);

      if (!token || token.k !== 'access') {
        return res.status(401).json({
          message: 'Please sign in again.'
        });
      }

      if (Date.now() / 1000 - token.s0 > SESSION_MAX) {
        return res.status(401).json({
          message: 'Your session has ended. Please sign in again.'
        });
      }

      const result = await query(
        'SELECT * FROM user_accounts WHERE user_id = $1',
        [token.u]
      );

      const user = result.rows[0];

      if (!user || user.account_status !== 'Active') {
        return res.status(403).json({
          message: 'This account is not active.'
        });
      }

      const newToken = await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO revoked_tokens
             (nonce, user_id, revoked_at, expires_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (nonce) DO NOTHING`,
          [token.n, token.u, now(), token.exp]
        );

        return issueAccessToken(user, token.s0);
      });

      return res.json({
        token: newToken,
        expiresIn: ACCESS_TTL
      });
    } catch (e) {
      console.error('Token refresh failed:', e.message);
      return res.status(500).json({ message: 'Unable to refresh session.' });
    }
  });
};
