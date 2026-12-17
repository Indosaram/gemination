import { createHash } from "node:crypto";
import * as z from "zod/v4";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
export const agentJournalFileSchema = z.strictObject({
  version: z.literal(1),
  records: z.record(z.string(), agentJournalRecordSchema),
});
type JournalFile = z.infer<typeof agentJournalFileSchema>;

export type Reservation =
  | { readonly kind: "new" }
  | { readonly kind: "pending" }
  | { readonly kind: "resume"; readonly record: AgentJournalRecord & { interactionId: string } }
  | { readonly kind: "replay"; readonly record: AgentJournalRecord & { response: unknown; interactionId: string } };

export function defaultAgentJournalPath(apiKey: string, env: NodeJS.ProcessEnv = process.env): string {
  const supplied = env.GEMINATION_AGENTS_STATE_DIR?.trim();
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  const directory = resolve(expandTilde(supplied || join(stateHome, "gemination", "agents")));
  ensureDirSecure(directory);
  const digest = createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
  return join(directory, `requests-${digest}.json`);
}

export class AgentRequestJournal {
  private records: Record<string, AgentJournalRecord> = {};
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = resolve(expandTilde(filePath));
    ensureDirSecure(dirname(this.filePath));
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = agentJournalFileSchema.parse(JSON.parse(readFileSync(this.filePath, "utf8")));
      this.records = { ...parsed.records };
    } catch {
      throw new AgentError(503, "agent_journal_unavailable");
    }
  }

  private save(): void {
    const keys = Object.keys(this.records);
    if (keys.length > 512) {
      const removable = keys
        .filter((key) => this.records[key]?.state === "completed")
        .sort((left, right) => (this.records[left]?.updatedAt ?? 0) - (this.records[right]?.updatedAt ?? 0));
      while (keys.length > 512 && removable.length) {
        const key = removable.shift()!;
        delete this.records[key];
        keys.pop();
      }
    }
    const payload: JournalFile = { version: 1, records: this.records };
    atomicWriteFile(this.filePath, JSON.stringify(payload));
  }

  get(key: string): AgentJournalRecord | undefined {
    return this.records[key];
  }

  reserve(key: string, fingerprint: string, now = Date.now()): Reservation {
    const existing = this.records[key];
    if (!existing) {
      this.records[key] = { fingerprint, state: "pending", updatedAt: now };
      this.save();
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
  }

  setInteraction(key: string, interactionId: string, now = Date.now()): void {
    const existing = this.records[key];
    if (!existing) throw new AgentError(500, "agent_journal_missing");
    const next: AgentJournalRecord = { ...existing, state: "in_progress", interactionId, updatedAt: now };
    this.records[key] = next;
    this.save();
  }

  complete(key: string, interactionId: string, response: unknown, now = Date.now()): void {
    const existing = this.records[key];
    if (!existing) throw new AgentError(500, "agent_journal_missing");
    const next: AgentJournalRecord = { ...existing, state: "completed", interactionId, response, updatedAt: now };
    this.records[key] = next;
    this.save();
  }

  markUnknown(key: string, now = Date.now()): void {
    const existing = this.records[key];
    if (!existing) return;
    const next: AgentJournalRecord = { fingerprint: existing.fingerprint, state: "unknown", updatedAt: now };
    this.records[key] = next;
    this.save();
  }

  forget(key: string): void {
    if (!(key in this.records)) return;
    delete this.records[key];
    this.save();
  }
}
