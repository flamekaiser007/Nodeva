import { verifySession } from './jwt.js';
import { createHash } from 'node:crypto';

export const SESSION_COOKIE = 'nodeva_session';

// Attaches req.userId/req.userEmail from a Bearer token, or 401s. Every
// route that trusts "who is making this request" must use this rather than
// reading a user_id out of the request body -- a body field is whatever the
// caller claims, a verified token is who they actually authenticated as.
export function requireAuth(secret, pool, isBrowserOrigin = () => false, onUnauthorized = null) {
  return (req, res, next) => {
    const unauthorized = error => onUnauthorized
      ? onUnauthorized(req, res)
      : res.status(401).json({ error });
    const header = req.get('authorization') ?? '';
    const [scheme, bearer] = header.split(' ');
    const cookie = !header && req.get('cookie')?.split(';').map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
    const token = scheme === 'Bearer' ? bearer : cookie;
    if (!token) {
      return unauthorized('missing bearer token');
    }
    if (cookie && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isBrowserOrigin(req.get('origin'), req)) {
      return res.status(403).json({ error: 'untrusted_origin' });
    }
    let session;
    try {
      session = verifySession(secret, token);
    } catch {
      // Deliberately one generic message for expired, malformed, and
      // tampered tokens alike -- distinguishing them in the response gives
      // an attacker free signal about which forgery attempts are "close".
      return unauthorized('invalid or expired token');
    }
    req.userId = session.userId;
    req.userEmail = session.email;
    if (!pool) return next();
    const tokenHash = createHash('sha256').update(token).digest('hex');
    return pool.query(`SELECT 1 FROM users WHERE user_id=$1 AND account_status='active'
       AND session_version=$2 AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE token_hash=$3)`,
    [session.userId, session.sessionVersion, tokenHash]).then(({ rows }) => {
      if (!rows.length) return unauthorized('invalid or expired token');
      req.sessionTokenHash = tokenHash;
      req.sessionExpiresAt = session.expiresAt;
      next();
    }, next);
  };
}
