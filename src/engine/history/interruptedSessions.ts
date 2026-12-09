// =============================================================================
// Interrupted-session recovery (A08.05, P-08)
//
// While a window runs, `SessionRecorder` keeps its session marker (see
// historyStore.ts) up to date: the open project, its file name, whether it has
// unsaved changes and the latest acknowledged recovery checkpoint. A clean exit
// removes the marker (the desktop main process does it when the window closes
// or reloads without a crash; see electron/historyStorage.ts).
//
// At the next start, `findInterruptedSessions` lists markers left by sessions
// that are no longer running. One with unsaved work and a checkpoint is offered:
//   - Recover as unsaved copy: `readRecoveredProject` reads and checks the
//     checkpoint like Open does; the app loads it with no file destination, so
//     the saved file is never overwritten unless the user saves over it.
//   - Keep for later: nothing changes; the marker keeps its checkpoint pinned
//     and the next start asks again.
//   - Delete recovery: `deleteRecovery` removes the checkpoint and the marker.
// Markers without unsaved work are removed; nothing is offered for them.
// =============================================================================

import { checkProjectData, readProjectFile } from '../../parser/project/projectFileIO';
import type { ProjectData } from '../../types';
import {
  HISTORY_STORE_VERSION, SESSION_MARKER_FORMAT,
  type HistoryProblem, type HistoryRecord, type HistoryStore, type SessionMarker, type SessionProject,
} from './historyStore';

export function createSessionId(now = new Date()): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `s-${now.getTime().toString(36)}-${random}`;
}

export interface SessionRecorderOptions {
  store: HistoryStore;
  sessionId: string;
  now?: () => Date;
  /** A marker could not be stored; the next update tries again. */
  onError?: (error: Error) => void;
}

/**
 * Writes this session's marker whenever what it records changes. Writes run
 * one at a time and only the newest state is written, so a burst of edits
 * costs at most one write in flight and one queued.
 */
export class SessionRecorder {
  private readonly now: () => Date;
  private readonly startedAt: string;
  private desired: SessionProject | undefined;
  private written: string | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly options: SessionRecorderOptions) {
    this.now = options.now ?? (() => new Date());
    this.startedAt = this.now().toISOString();
  }

  get sessionId(): string {
    return this.options.sessionId;
  }

  /** Record the project this session has open now (undefined: none). */
  update(project: SessionProject | undefined): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.desired = project === undefined ? undefined : { ...project, ...(project.checkpoint ? { checkpoint: { ...project.checkpoint } } : {}) };
    return this.pump();
  }

  /** Resolves once the newest state is stored or failed: true only when it is stored. */
  async flush(): Promise<boolean> {
    while (this.running) await this.running;
    return this.written === JSON.stringify(this.desired ?? null);
  }

  /** Remove the marker: this session ended cleanly. No later update writes it again. */
  async end(): Promise<void> {
    this.stopped = true;
    await this.flush();
    await this.options.store.removeSession(this.options.sessionId);
  }

  private pump(): Promise<void> {
    if (this.running) return this.running;
    const run = (async () => {
      for (;;) {
        const signature = JSON.stringify(this.desired ?? null);
        if (signature === this.written || this.stopped) return;
        const marker: SessionMarker = {
          format: SESSION_MARKER_FORMAT,
          version: HISTORY_STORE_VERSION,
          sessionId: this.options.sessionId,
          startedAt: this.startedAt,
          updatedAt: this.now().toISOString(),
          ...(this.desired ? { project: this.desired } : {}),
        };
        try {
          await this.options.store.writeSession(marker);
          this.written = signature;
        } catch (error) {
          this.options.onError?.(error as Error);
          return;
        }
      }
    })();
    this.running = run.finally(() => { this.running = null; });
    return this.running;
  }
}

/** Work an interrupted session left: its marker and the checkpoint to offer. */
export interface InterruptedSession {
  marker: SessionMarker;
  project: SessionProject & { checkpoint: NonNullable<SessionProject['checkpoint']> };
  record: HistoryRecord;
}

export interface InterruptedSessionScan {
  sessions: InterruptedSession[];
  /** Damaged markers or recovery copies found; reported, never shown as "nothing to recover". */
  problems: HistoryProblem[];
}

export interface FindInterruptedOptions {
  /** This window's own session, never offered. */
  currentSessionId: string;
  /** Sessions still running elsewhere (other browser tabs); their markers are left alone. */
  liveSessionIds?: ReadonlySet<string>;
}

/**
 * Markers left by sessions that are no longer running. Those with unsaved work
 * and a readable checkpoint are returned, newest first; the rest are removed.
 */
export async function findInterruptedSessions(store: HistoryStore, options: FindInterruptedOptions): Promise<InterruptedSessionScan> {
  const listing = await store.listSessions();
  const problems = [...listing.problems];
  const sessions: InterruptedSession[] = [];
  for (const marker of listing.sessions) {
    if (marker.sessionId === options.currentSessionId || options.liveSessionIds?.has(marker.sessionId)) continue;
    const project = marker.project;
    if (!project?.unsaved || !project.checkpoint) {
      // Ended with nothing unsaved (or nothing checkpointed yet): nothing to offer.
      await store.removeSession(marker.sessionId).catch(() => undefined);
      continue;
    }
    const history = await store.list(project.projectId);
    problems.push(...history.problems);
    const record = history.records.find((entry) => entry.id === project.checkpoint!.recordId);
    if (!record) {
      // Gone, or set aside as damaged (its bytes stay in quarantine): report it once.
      problems.push({
        entry: `${project.projectName} recovery checkpoint`,
        reason: 'the recovery copy of an interrupted session is missing or damaged',
      });
      await store.removeSession(marker.sessionId).catch(() => undefined);
      continue;
    }
    sessions.push({ marker, project: { ...project, checkpoint: project.checkpoint }, record });
  }
  sessions.sort((a, b) => b.project.checkpoint.at.localeCompare(a.project.checkpoint.at));
  return { sessions, problems };
}

/**
 * The interrupted work as a project, checked with the same rules as a
 * restore (A08.07). Throws, changing nothing, when it cannot be used.
 */
export async function readRecoveredProject(store: HistoryStore, interrupted: InterruptedSession): Promise<ProjectData> {
  const { projectId, checkpoint } = interrupted.project;
  const content = await store.read(projectId, checkpoint.recordId);
  const read = readProjectFile(content, { createId: () => projectId, checkFileSize: false });
  if (!read.success) throw new Error(`The recovered work cannot be opened: ${summarize(read.errors)}`);
  const checked = checkProjectData(read.data.project);
  if (!checked.success) throw new Error(`The recovered work cannot be opened: ${summarize(checked.errors)}`);
  return checked.data.project;
}

/** Called after the recovered copy is open and this session's marker names its checkpoint. */
export function releaseInterrupted(store: HistoryStore, interrupted: InterruptedSession): Promise<void> {
  return store.removeSession(interrupted.marker.sessionId);
}

/** Delete recovery: the checkpoint first, then the marker, so a failure leaves it offered again. */
export async function deleteRecovery(store: HistoryStore, interrupted: InterruptedSession): Promise<void> {
  const { projectId, checkpoint } = interrupted.project;
  const listing = await store.list(projectId);
  if (listing.records.some((entry) => entry.id === checkpoint.recordId)) await store.remove(projectId, checkpoint.recordId);
  await store.removeSession(interrupted.marker.sessionId);
}

function summarize(errors: { message: string }[]): string {
  const shown = errors.slice(0, 3).map((error) => error.message).join('; ');
  return errors.length > 3 ? `${shown} (and ${errors.length - 3} more)` : shown;
}
