function parseBoundedInteger(value, { name, fallback, min, max }) {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(String(value))) throw new Error(`${name} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

const MAX_ACTIVE_SESSIONS = parseBoundedInteger(process.env.MAX_ACTIVE_SESSIONS, {
  name: 'MAX_ACTIVE_SESSIONS', fallback: 10, min: 1, max: 100,
});
const MAX_INFLIGHT_CONNECTS_PER_IP = 3;
const CONNECT_SLOT_RETRY_AFTER_SECONDS = 60;
const inFlightByIp = new Map();

function hasSessionCapacity(sessions) {
  return sessions.size < MAX_ACTIVE_SESSIONS;
}

/** Reserve one concurrent connection attempt for an IP. Always call release(). */
function reserveConnectAttempt(ip) {
  const key = typeof ip === 'string' && ip.trim() ? ip.trim() : 'unknown';
  const current = inFlightByIp.get(key) || 0;
  if (current >= MAX_INFLIGHT_CONNECTS_PER_IP) {
    return { ok: false, retryAfter: CONNECT_SLOT_RETRY_AFTER_SECONDS, release() {} };
  }

  inFlightByIp.set(key, current + 1);
  let released = false;
  return {
    ok: true,
    release() {
      if (released) return;
      released = true;
      const remaining = (inFlightByIp.get(key) || 1) - 1;
      if (remaining <= 0) inFlightByIp.delete(key);
      else inFlightByIp.set(key, remaining);
    },
  };
}

function getInFlightConnectCount(ip) {
  const key = typeof ip === 'string' && ip.trim() ? ip.trim() : 'unknown';
  return inFlightByIp.get(key) || 0;
}

module.exports = {
  MAX_ACTIVE_SESSIONS,
  parseBoundedInteger,
  MAX_INFLIGHT_CONNECTS_PER_IP,
  CONNECT_SLOT_RETRY_AFTER_SECONDS,
  hasSessionCapacity,
  reserveConnectAttempt,
  getInFlightConnectCount,
};
