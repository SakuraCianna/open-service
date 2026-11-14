export interface RoomEntry { code: string; inviteToken?: string }

export function parseRoomEntry(input: string, baseUrl: string): RoomEntry | null {
  const value = input.trim();
  if (/^[a-z0-9]{6}$/i.test(value)) return { code: value.toUpperCase() };
  try {
    const url = new URL(value, baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const match = /^\/watch\/([a-z0-9]{6})\/?$/i.exec(url.pathname);
    if (!match) return null;
    const invites = new URLSearchParams(url.hash.slice(1)).getAll('invite');
    if (invites.length > 1 || invites.length === 1 && !invites[0]) return null;
    return { code: match[1].toUpperCase(), ...(invites[0] ? { inviteToken: invites[0] } : {}) };
  } catch { return null; }
}
