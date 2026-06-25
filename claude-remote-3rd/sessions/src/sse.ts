/** Frame one MA event as SSE. event: line + data: JSON + blank line.
 *  data.type and the event: line both carry the dotted full type (pin vs SDK parser — spec §6/§9.4). */
export function formatSse(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function heartbeat(): string {
  return ": heartbeat\n\n";
}
