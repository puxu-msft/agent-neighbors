/** Frame one MA event as SSE. event: line + optional id: line (the per-session seq cursor, for
 *  Last-Event-ID reconnect) + data: JSON + blank line.
 *  data.type and the event: line both carry the dotted full type (pin vs SDK parser — spec §6/§9.4). */
export function formatSse(type: string, data: unknown, seq?: number): string {
  const id = seq === undefined ? "" : `id: ${seq}\n`;
  return `event: ${type}\n${id}data: ${JSON.stringify(data)}\n\n`;
}

export function heartbeat(): string {
  return ": heartbeat\n\n";
}
