import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as z from "zod/v4";
import { atomicWriteFile, ensureDirSecure, expandTilde } from "./config.ts";
import { AgentError } from "./gemini-agents.ts";

export const agentJournalRecordSchema = z.strictObject({
  fingerprint: z.string().min(1),
  state: z.enum(["pending", "in_progress", "completed", "unknown"]),
  interactionId: z.string().min(1).optional(),
  response: z.unknown().optional(),
  updatedAt: z.number(),
});
export type AgentJournalRecord = z.infer<typeof agentJournalRecordSchema>;

export const agentResponseRecordSchema = z.strictObject({
  id: z.string().min(1),
  interactionId: z.string().min(1),
  model: z.string().min(1),
  instructions: z.string().nullable(),
  metadata: z.record(z.string(), z.string()),
  createdAt: z.number(),
  completedAt: z.number().nullable(),
  status: z.enum(["in_progress", "completed", "failed", "cancelled", "incomplete"]),
  outputText: z.string().optional(),
  error: z.object({ code: z.string(), message: z.string() }).nullable().optional(),
  incompleteReason: z.string().optional(),
  updatedAt: z.number(),
});
export type AgentResponseRecord = z.infer<typeof agentResponseRecordSchema>;

export const agentJournalFileSchema = z.strictObject({
  version: z.literal(1),
  records: z.record(z.string(), agentJournalRecordSchema),
  responses: z.record(z.string(), agentResponseRecordSchema).optional(),
});
type JournalFile = z.infer<typeof agentJournalFileSchema>;

export type Reservation =
  | { readonly kind: "new" }
  | { readonly kind: "pending" }
  | { readonly kind: "resume"; readonly record: AgentJournalRecord & { interactionId: string } }
  | { readonly kind: "replay"; readonly record: AgentJournalRecord & { response: unknown; interactionId: string } };

interface FileStatMarker {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
}

function emptyDict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function defaultAgentJournalPath(
  apiKey: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const supplied = env.GEMINATION_AGENTS_STATE_DIR?.trim();
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  const directory = resolve(expandTilde(supplied || join(stateHome, "gemination", "agents")));
  ensureDirSecure(directory);
  const digest = createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
  return join(directory, `requests-${digest}.json`);
}

export class AgentRequestJournal {
  private records: Record<string, AgentJournalRecord> = emptyDict();
  private responses: Record<string, AgentResponseRecord> = emptyDict();
  private lastStat: FileStatMarker | undefined;
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = resolve(expandTilde(filePath));
    ensureDirSecure(dirname(this.filePath));
    this.withLock(() => {
      this.syncIfChanged();
    });
  }

  private withLock<T>(operation: () => T): T {
    using lock = new Database(`${this.filePath}.lock`);
    lock.exec("PRAGMA busy_timeout = 5000");
    return lock.transaction(operation).immediate();
  }

  private readStat(): FileStatMarker | undefined {
    if (!existsSync(this.filePath)) return undefined;
    try {
      const st = statSync(this.filePath);
      return { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      throw new AgentError(503, "agent_journal_unavailable");
    }
  }

  private syncIfChanged(): void {
    const st = this.readStat();
    if (!st) {
      this.records = emptyDict();
      this.responses = emptyDict();
      this.lastStat = undefined;
      return;
    }
    if (
      this.lastStat &&
      this.lastStat.ino === st.ino &&
      this.lastStat.mtimeMs === st.mtimeMs &&
      this.lastStat.size === st.size
    ) {
      return;
    }
    this.load(st);
  }

  private load(st?: FileStatMarker): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = agentJournalFileSchema.parse(JSON.parse(readFileSync(this.filePath, "utf8")));
      const nextRecords = emptyDict<AgentJournalRecord>();
      for (const [key, value] of Object.entries(parsed.records)) {
        nextRecords[key] = value;
      }
      const nextResponses = emptyDict<AgentResponseRecord>();
      for (const [key, value] of Object.entries(parsed.responses ?? {})) {
        nextResponses[key] = value;
      }
      this.records = nextRecords;
      this.responses = nextResponses;
      this.lastStat = st ?? this.readStat();
    } catch {
      throw new AgentError(503, "agent_journal_unavailable");
    }
  }

  private save(now = Date.now()): void {
    let keys = Object.keys(this.records);
    if (keys.length > 512) {
      const removable = keys
        .filter((key) => this.records[key]?.state === "completed")
        .sort((left, right) => (this.records[left]?.updatedAt ?? 0) - (this.records[right]?.updatedAt ?? 0));
      let remaining = keys.length;
      while (remaining > 512 && removable.length) {
        const key = removable.shift()!;
        delete this.records[key];
        remaining--;
      }
    }
    keys = Object.keys(this.records);
    if (keys.length > 1024) {
      const cutoff = now - 24 * 60 * 60 * 1000;
      const stale = keys
        .filter((key) => (this.records[key]?.updatedAt ?? 0) < cutoff)
        .sort((left, right) => (this.records[left]?.updatedAt ?? 0) - (this.records[right]?.updatedAt ?? 0));
      let remaining = keys.length;
      while (remaining > 1024 && stale.length) {
        const key = stale.shift()!;
        delete this.records[key];
        remaining--;
      }
    }
    const responseKeys = Object.keys(this.responses);
    if (responseKeys.length > 512) {
      const removable = responseKeys
        .sort((left, right) => (this.responses[left]?.updatedAt ?? 0) - (this.responses[right]?.updatedAt ?? 0));
      let remaining = responseKeys.length;
      while (remaining > 512 && removable.length) {
        const id = removable.shift()!;
        delete this.responses[id];
        remaining--;
      }
    }
    const payload: JournalFile = {
      version: 1,
      records: this.records,
      ...(Object.keys(this.responses).length > 0 ? { responses: this.responses } : {}),
    };
    atomicWriteFile(this.filePath, JSON.stringify(payload));
    this.lastStat = this.readStat();
  }

  get(key: string): AgentJournalRecord | undefined {
    this.syncIfChanged();
    return Object.hasOwn(this.records, key) ? this.records[key] : undefined;
  }

  getResponse(id: string): AgentResponseRecord | undefined {
    this.syncIfChanged();
    return Object.hasOwn(this.responses, id) ? this.responses[id] : undefined;
  }

  upsertResponse(record: AgentResponseRecord): void {
    this.withLock(() => {
      this.syncIfChanged();
      this.responses[record.id] = record;
      this.save(record.updatedAt);
    });
  }

  reserve(key: string, fingerprint: string, now = Date.now()): Reservation {
    return this.withLock(() => {
      this.syncIfChanged();
      const existing = Object.hasOwn(this.records, key) ? this.records[key] : undefined;
      if (!existing) {
        this.records[key] = { fingerprint, state: "pending", updatedAt: now };
        this.save(now);
        return { kind: "new" };
      }
      if (existing.fingerprint !== fingerprint) throw new AgentError(409, "idempotency_key_conflict");
      if (existing.state === "completed" && existing.response !== undefined && existing.interactionId) {
        return { kind: "replay", record: existing as AgentJournalRecord & { response: unknown; interactionId: string } };
      }
      if (existing.state === "in_progress" && existing.interactionId) {
        return { kind: "resume", record: existing as AgentJournalRecord & { interactionId: string } };
      }
      if (existing.state === "pending") return { kind: "pending" };
      throw new AgentError(409, "idempotency_outcome_unknown");
    });
  }

  setInteraction(key: string, interactionId: string, now = Date.now()): void {
    this.withLock(() => {
      this.syncIfChanged();
      const existing = Object.hasOwn(this.records, key) ? this.records[key] : undefined;
      if (!existing) throw new AgentError(500, "agent_journal_missing");
      const next: AgentJournalRecord = { ...existing, state: "in_progress", interactionId, updatedAt: now };
      this.records[key] = next;
      this.save(now);
    });
  }

  complete(key: string, interactionId: string, response: unknown, now = Date.now()): void {
    this.withLock(() => {
      this.syncIfChanged();
      const existing = Object.hasOwn(this.records, key) ? this.records[key] : undefined;
      if (!existing) throw new AgentError(500, "agent_journal_missing");
      const next: AgentJournalRecord = { ...existing, state: "completed", interactionId, response, updatedAt: now };
      this.records[key] = next;
      this.save(now);
    });
  }

  markUnknown(key: string, now = Date.now()): void {
    this.withLock(() => {
      this.syncIfChanged();
      const existing = Object.hasOwn(this.records, key) ? this.records[key] : undefined;
      if (!existing) return;
      const next: AgentJournalRecord = { fingerprint: existing.fingerprint, state: "unknown", updatedAt: now };
      this.records[key] = next;
      this.save(now);
    });
  }

  forget(key: string): void {
    this.withLock(() => {
      this.syncIfChanged();
      if (!Object.hasOwn(this.records, key)) return;
      delete this.records[key];
      this.save();
    });
  }
}
