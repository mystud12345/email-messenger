/**
 * Return messages in chronological order (oldest first).
 * Invalid/missing timestamps remain stable at the end so they cannot make a
 * newly sent message jump above messages with valid dates.
 */
export function sortMessagesChronologically(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .map((message, index) => ({ message, index, timestamp: Date.parse(message?.sentAt || '') }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.timestamp);
      const bValid = Number.isFinite(b.timestamp);
      if (aValid && bValid) return (a.timestamp - b.timestamp) || (a.index - b.index);
      if (aValid) return -1;
      if (bValid) return 1;
      return a.index - b.index;
    })
    .map(({ message }) => message);
}
