export function reconnectDelay(attempt: number, random = Math.random): number {
  const base = Math.min(1000 * 2 ** Math.min(Math.max(attempt, 0), 5), 30000);
  return Math.min(30000, Math.round(base * (1 + random() * 0.2)));
}
