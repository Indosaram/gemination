import { randomBytes } from "node:crypto";

export interface IssuedImageTicket {
  token: string;
  expiresAt: number;
}

interface StoredImageTicket {
  data: Buffer;
  mimeType: string;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 120_000;
const MAX_TICKETS = 64;

export class ImageTicketStore {
  private readonly tickets = new Map<string, StoredImageTicket>();

  issue(data: Buffer, mimeType: string, ttlMs = DEFAULT_TTL_MS): IssuedImageTicket {
    const now = Date.now();
    this.pruneExpired(now);
    while (this.tickets.size >= MAX_TICKETS) {
      const oldestKey = this.tickets.keys().next().value;
      if (oldestKey === undefined) break;
      this.tickets.delete(oldestKey);
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = now + ttlMs;
    this.tickets.set(token, { data, mimeType, expiresAt });
    return { token, expiresAt };
  }

  consume(token: string): { data: Buffer; mimeType: string } | null {
    if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      return null;
    }
    const entry = this.tickets.get(token);
    if (!entry) return null;
    this.tickets.delete(token);
    if (Date.now() > entry.expiresAt) {
      return null;
    }
    return { data: entry.data, mimeType: entry.mimeType };
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.tickets) {
      if (now > entry.expiresAt) {
        this.tickets.delete(key);
      }
    }
  }
}
