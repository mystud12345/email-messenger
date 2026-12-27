'use strict';

const DEFAULT_WINDOW = 50;

function asSafeUid(value) {
  const uid = Number(value);
  return Number.isSafeInteger(uid) && uid >= 1 ? uid : null;
}

function normalizeUidValidity(value) {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

/**
 * Build a bounded UID sync plan. A UIDVALIDITY change invalidates every cached
 * UID in that mailbox. Large gaps are caught up by replacing the bounded window
 * rather than issuing an unbounded FETCH.
 */
function createUidSyncPlan(checkpoint, mailbox, limit = DEFAULT_WINDOW) {
  const uidNext = asSafeUid(mailbox && mailbox.uidNext);
  const uidValidity = normalizeUidValidity(mailbox && mailbox.uidValidity);
  const windowSize = Number(limit);
  if (!uidNext || !uidValidity || !Number.isSafeInteger(windowSize) || windowSize < 1 || windowSize > 500) {
    return { mode: 'invalid', range: null, reconcileRange: null, reset: false, uidValidity, highestUid: null };
  }

  const lastUid = uidNext - 1;
  if (lastUid < 1) {
    return { mode: checkpoint ? 'unchanged' : 'initial-empty', range: null, reconcileRange: null, reset: Boolean(!checkpoint || normalizeUidValidity(checkpoint.uidValidity) !== uidValidity), uidValidity, highestUid: 0 };
  }

  const windowStart = Math.max(1, lastUid - windowSize + 1);
  const reconcileRange = `${windowStart}:${lastUid}`;
  const previousValidity = normalizeUidValidity(checkpoint && checkpoint.uidValidity);
  const mailboxPath = String(mailbox && mailbox.path || '');
  const previousPath = String(checkpoint && checkpoint.mailboxPath || '');
  const previousHighest = asSafeUid(checkpoint && checkpoint.highestUid) || 0;
  const reset = !checkpoint || previousValidity !== uidValidity || (previousPath && mailboxPath && previousPath !== mailboxPath) || previousHighest > lastUid;

  if (reset) {
    return { mode: 'reset', range: reconcileRange, reconcileRange, reset: true, uidValidity, highestUid: lastUid, windowStart, lastUid };
  }

  const nextUid = previousHighest + 1;
  if (nextUid > lastUid) {
    return { mode: 'unchanged', range: null, reconcileRange, reset: false, uidValidity, highestUid: lastUid, windowStart, lastUid };
  }

  const gap = lastUid - nextUid + 1;
  if (gap > windowSize) {
    return { mode: 'catch-up', range: reconcileRange, reconcileRange, reset: true, uidValidity, highestUid: lastUid, windowStart, lastUid };
  }

  return { mode: 'incremental', range: `${nextUid}:${lastUid}`, reconcileRange, reset: false, uidValidity, highestUid: lastUid, windowStart, lastUid };
}

function reconcileMailboxMessages(allMessages, mailboxKey, existingUids, plan, limit = DEFAULT_WINDOW) {
  const valid = existingUids instanceof Set ? existingUids : new Set(existingUids || []);
  const retained = (allMessages || []).filter((message) => {
    if (message.mailboxKey !== mailboxKey) return true;
    if (plan.reset) return false;
    const uid = Number(message.uid);
    if (Number.isSafeInteger(uid) && uid >= plan.windowStart && uid <= plan.lastUid) return valid.has(uid);
    return true;
  });
  const mailboxMessages = retained.filter((message) => message.mailboxKey === mailboxKey)
    .sort((a, b) => Number(b.uid) - Number(a.uid))
    .slice(0, limit);
  const keep = new Set(mailboxMessages.map((message) => `${message.mailboxKey}:${message.uid}`));
  return retained.filter((message) => message.mailboxKey !== mailboxKey || keep.has(`${message.mailboxKey}:${message.uid}`));
}

function getBoundedMap(map, key) {
  if (!(map instanceof Map) || !map.has(key)) return undefined;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  return value;
}

function setBoundedMap(map, key, value, maxEntries = 500) {
  if (!(map instanceof Map)) throw new TypeError('cache must be a Map');
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) map.delete(map.keys().next().value);
  return map;
}

module.exports = {
  asSafeUid,
  normalizeUidValidity,
  createUidSyncPlan,
  reconcileMailboxMessages,
  setBoundedMap,
  getBoundedMap,
};
