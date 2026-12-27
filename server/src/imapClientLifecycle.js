// Shared IMAP client shutdown helpers. Kept separate from mailSync so session
// lifecycle code can close clients without importing imapflow or its runtime.

const IMAP_LOGOUT_TIMEOUT_MS = 2000;

async function closeImapClient(client) {
  if (!client) return;

  try {
    if (client.usable && !client.closed && typeof client.logout === 'function') {
      let timeoutId;
      try {
        await Promise.race([
          Promise.resolve().then(() => client.logout()),
          new Promise((resolve) => {
            timeoutId = setTimeout(resolve, IMAP_LOGOUT_TIMEOUT_MS);
            if (typeof timeoutId.unref === 'function') timeoutId.unref();
          }),
        ]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    }
  } catch (_) {
    // A failed logout must not prevent the socket from being force-closed.
  }

  try {
    if (typeof client.close === 'function') client.close();
  } catch (_) {
    // Shutdown is best-effort; callers must still be able to remove the session.
  }
}

async function closeSessionImapClients(session) {
  if (!session || !session.imapClients) return;

  const slots = Object.values(session.imapClients);
  // Detach handles immediately so no later request can reuse a client being closed.
  session.imapClients = {};

  const clients = [...new Set(slots.map((slot) => slot && slot.client).filter(Boolean))];
  await Promise.allSettled(clients.map((client) => closeImapClient(client)));
}

module.exports = {
  closeImapClient,
  closeSessionImapClients,
};
