import { InvalidateSync } from "@/utils/sync";
import { RawJSONLines, RawJSONLinesSchema } from "../types";
import { parseClaudeGoalStatusTranscriptEvent, type ClaudeGoalStatusTranscriptEvent } from "../claudeGoalStatus";
import { join } from "node:path";
import { open } from "node:fs/promises";
import { readLinesFrom } from "./jsonlLines";
import { logger } from "@/ui/logger";
import { startFileWatcher } from "@/modules/watcher/startFileWatcher";
import { getProjectPath } from "./path";

/**
 * Known internal Claude Code event types that should be silently skipped.
 * These are written to session JSONL files by Claude Code but are not 
 * actual conversation messages - they're internal state/tracking events.
 */
const INTERNAL_CLAUDE_EVENT_TYPES = new Set([
    'file-history-snapshot',
    'change',
    'queue-operation',
]);

export type ScannerTranscriptEvent = ClaudeGoalStatusTranscriptEvent;

/**
 * How far a transcript has been read. Transcripts are append-only JSONL, so
 * each sync only has to parse the bytes written since the previous one — a
 * long session's file reaches hundreds of megabytes, and re-parsing all of it
 * every few seconds pins a CPU core for the life of the process.
 */
type TranscriptCursor = {
    /** Inode of the file the offset belongs to. */
    ino: number
    /** Bytes consumed so far; always just past a complete line. */
    offset: number
};

/** Cursor inode marking a transcript already reported as missing; no real file has it. */
const MISSING_TRANSCRIPT_INO = -1;

type SessionLogEntry =
    | { kind: 'message'; key: string; message: RawJSONLines }
    | { kind: 'transcript-event'; key: string; event: ScannerTranscriptEvent };

export async function createSessionScanner(opts: {
    sessionId: string | null,
    workingDirectory: string
    /** The environment Claude runs with, so the scanner reads the transcripts it writes. */
    env?: NodeJS.ProcessEnv
    onMessage: (message: RawJSONLines) => void
    onTranscriptEvent?: (event: ScannerTranscriptEvent) => void
    /**
     * How long the transcript's parent directory may stay unwatchable before
     * its watcher gives up. This does not bound a late transcript file.
     */
    missingFileTimeoutMs?: number
}) {

    // Resolve project directory
    const projectDir = getProjectPath(opts.workingDirectory, opts.env);

    // Finished, pending finishing and current session
    let finishedSessions = new Set<string>();
    let pendingSessions = new Set<string>();
    let currentSessionId: string | null = null;
    let watchers = new Map<string, (() => void)>();
    let processedEntryKeys = new Set<string>();
    // Sessions whose project directory stayed unwatchable. Their watcher gave
    // up, so do not keep re-creating it on every sync. A merely absent file is
    // watched through its parent directory and never enters this set.
    let deadSessions = new Set<string>();
    // Read position per session transcript, see TranscriptCursor.
    let cursors = new Map<string, TranscriptCursor>();

    // Mark existing entries as processed and start watching the initial session
    if (opts.sessionId) {
        const marked = await readSessionEntries(projectDir, opts.sessionId, cursors, (entry) => {
            processedEntryKeys.add(entry.key);
        });
        logger.debug(`[SESSION_SCANNER] Marking ${marked} existing entries as processed from session ${opts.sessionId}`);
        // IMPORTANT: Also start watching the initial session file because Claude Code
        // may continue writing to it even after creating a new session with --resume
        // (agent tasks and other updates can still write to the original session file)
        currentSessionId = opts.sessionId;
    }

    // Main sync function
    const sync = new InvalidateSync(async () => {

        // Collect session ids - include ALL sessions that have watchers
        // This ensures we continue processing sessions that Claude Code may still write to
        let sessions: string[] = [];
        for (let p of pendingSessions) {
            if (!deadSessions.has(p)) {
                sessions.push(p);
            }
        }
        if (currentSessionId && !pendingSessions.has(currentSessionId) && !deadSessions.has(currentSessionId)) {
            sessions.push(currentSessionId);
        }
        // Also process sessions that have active watchers (they may still receive updates)
        for (let [sessionId] of watchers) {
            if (!sessions.includes(sessionId) && !deadSessions.has(sessionId)) {
                sessions.push(sessionId);
            }
        }

        // Process sessions
        for (let session of sessions) {
            let skipped = 0;
            let sentMessages = 0;
            let sentTranscriptEvents = 0;
            // Entries are handled as they are read, never collected: a long
            // transcript does not fit in memory as parsed objects.
            const found = await readSessionEntries(projectDir, session, cursors, (entry) => {
                if (processedEntryKeys.has(entry.key)) {
                    skipped++;
                    return;
                }
                processedEntryKeys.add(entry.key);
                if (entry.kind === 'message') {
                    logger.debug(`[SESSION_SCANNER] Sending new message: type=${entry.message.type}, uuid=${entry.message.type === 'summary' ? entry.message.leafUuid : entry.message.uuid}`);
                    opts.onMessage(entry.message);
                    sentMessages++;
                } else {
                    logger.debug(`[SESSION_SCANNER] Sending new transcript event: type=${entry.event.type}, uuid=${entry.event.uuid}`);
                    opts.onTranscriptEvent?.(entry.event);
                    sentTranscriptEvents++;
                }
            });
            if (found > 0) {
                logger.debug(`[SESSION_SCANNER] Session ${session}: found=${found}, skipped=${skipped}, sentMessages=${sentMessages}, sentTranscriptEvents=${sentTranscriptEvents}`);
            }
        }

        // Move pending sessions to finished sessions (but keep processing them via watchers)
        for (let p of sessions) {
            if (pendingSessions.has(p)) {
                pendingSessions.delete(p);
                finishedSessions.add(p);
            }
        }

        // Update watchers for all sessions
        for (let p of sessions) {
            if (!watchers.has(p) && !deadSessions.has(p)) {
                logger.debug(`[SESSION_SCANNER] Starting watcher for session: ${p}`);
                watchers.set(p, startFileWatcher(
                    join(projectDir, `${p}.jsonl`),
                    () => { sync.invalidate(); },
                    {
                        missingFileTimeoutMs: opts.missingFileTimeoutMs,
                        onGaveUp: () => {
                            // The project directory stayed unwatchable. Tear
                            // down and blacklist the session so the collection
                            // loop does not resurrect the failed watcher.
                            logger.debug(`[SESSION_SCANNER] Session ${p} transcript unreachable (directory unwatchable) — dropping it`);
                            watchers.get(p)?.();
                            watchers.delete(p);
                            deadSessions.add(p);
                            pendingSessions.delete(p);
                        },
                    },
                ));
            }
        }
    });
    await sync.invalidateAndAwait();

    // Periodic sync
    const intervalId = setInterval(() => { sync.invalidate(); }, 3000);

    // Public interface
    return {
        cleanup: async () => {
            clearInterval(intervalId);
            // The final sync can create watchers, so flush and stop before
            // disposing the map. Otherwise cleanup can leak newly-created
            // directory watchers.
            await sync.invalidateAndAwait();
            sync.stop();
            for (let w of watchers.values()) {
                w();
            }
            watchers.clear();
        },
        onNewSession: async (sessionId: string, options?: { treatExistingAsProcessed?: boolean }) => {
            const wasDead = deadSessions.delete(sessionId);
            if (wasDead) {
                logger.debug(`[SESSION_SCANNER] Reviving previously-dropped session: ${sessionId}`);
            }
            if (currentSessionId === sessionId) {
                if (wasDead) {
                    // A re-announced current session may have been dropped
                    // while its directory was unavailable. Do not let the
                    // same-id fast path prevent its watcher from returning.
                    sync.invalidate();
                } else {
                    logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is the same as the current session, skipping`);
                }
                return;
            }
            if (!wasDead && finishedSessions.has(sessionId)) {
                logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is already finished, skipping`);
                return;
            }
            if (!wasDead && pendingSessions.has(sessionId)) {
                logger.debug(`[SESSION_SCANNER] New session: ${sessionId} is already pending, skipping`);
                return;
            }
            // When the caller already has these messages (typical for
            // happy-reconnect — the server holds the history from prior
            // turns and metadata.claudeSessionId simply hadn't propagated
            // by the time we built the scanner), pre-mark whatever is on
            // disk so the first invalidate() does not replay the entire
            // file as fresh user prompts. Without this, every previous
            // user message re-appears in the chat after reconnect.
            if (options?.treatExistingAsProcessed) {
                const existing = await readSessionEntries(projectDir, sessionId, cursors, (entry) => {
                    processedEntryKeys.add(entry.key);
                });
                logger.debug(`[SESSION_SCANNER] Pre-marking ${existing} existing entries as processed for new session ${sessionId}`);
            }
            if (currentSessionId) {
                pendingSessions.add(currentSessionId);
            }
            logger.debug(`[SESSION_SCANNER] New session: ${sessionId}`)
            currentSessionId = sessionId;
            sync.invalidate();
        },
    }
}

export type SessionScanner = ReturnType<typeof createSessionScanner>;


//
// Helpers
//

function messageKey(message: RawJSONLines): string {
    if (message.type === 'user') {
        return message.uuid;
    } else if (message.type === 'assistant') {
        return message.uuid;
    } else if (message.type === 'summary') {
        return 'summary: ' + message.leafUuid + ': ' + message.summary;
    } else if (message.type === 'system') {
        return message.uuid;
    } else {
        throw Error() // Impossible
    }
}

function transcriptEventKey(event: ScannerTranscriptEvent): string {
    return `event:${event.uuid}`;
}

/**
 * Read and parse the part of a session log file that has not been read yet.
 * Returns only valid conversation messages and recognized side-channel events,
 * silently skipping internal events.
 *
 * `cursors` remembers how far each transcript was read, so a call returns only
 * the entries appended since the previous one and costs nothing when the file
 * did not grow. A file that shrank or was replaced (different inode) is read
 * again from the start; callers de-duplicate by entry key, so a re-read never
 * re-delivers an entry.
 */
/**
 * Feed the entries appended to a session transcript since the last call to
 * `onEntry`, and return how many there were. The file is read in bounded
 * chunks and entries are handed over one at a time, so neither the text nor
 * the parsed entries of a large transcript are ever held at once.
 */
async function readSessionEntries(
    projectDir: string,
    sessionId: string,
    cursors: Map<string, TranscriptCursor>,
    onEntry: (entry: SessionLogEntry) => void,
): Promise<number> {
    const expectedSessionFile = join(projectDir, `${sessionId}.jsonl`);
    let count = 0;
    const emit = (entry: SessionLogEntry) => {
        count++;
        onEntry(entry);
    };
    const parseLine = (l: string) => {
        try {
            if (l.trim() === '') {
                return;
            }
            let message = JSON.parse(l);

            // Silently skip known internal Claude Code events
            // These are state/tracking events, not conversation messages
            if (message.type && INTERNAL_CLAUDE_EVENT_TYPES.has(message.type)) {
                return;
            }

            const transcriptEvent = parseClaudeGoalStatusTranscriptEvent(message);
            if (transcriptEvent) {
                emit({
                    kind: 'transcript-event',
                    key: transcriptEventKey(transcriptEvent),
                    event: transcriptEvent,
                });
                return;
            }

            let parsed = RawJSONLinesSchema.safeParse(message);
            if (!parsed.success) {
                // Unknown message types are silently skipped
                return;
            }
            emit({
                kind: 'message',
                key: messageKey(parsed.data),
                message: parsed.data,
            });
        } catch (e) {
            logger.debug(`[SESSION_SCANNER] Error processing message: ${e}`);
        }
    };
    // A line without its newline is either still being written (left for the
    // next sync) or the last line of a file that does not end in one — taken
    // now if it already parses, so such a file is read exactly as before.
    const isCompleteLine = (tail: string) => {
        try {
            JSON.parse(tail);
            return true;
        } catch {
            return false;
        }
    };

    let handle;
    try {
        handle = await open(expectedSessionFile, 'r');
    } catch (error) {
        // A session Claude announced but never wrote to (the user resumed
        // another one straight away) is polled for the life of the process.
        // Say it is missing once, not on every poll.
        if (cursors.get(sessionId)?.ino !== MISSING_TRANSCRIPT_INO) {
            logger.debug(`[SESSION_SCANNER] Session file not found: ${expectedSessionFile}`);
            cursors.set(sessionId, { ino: MISSING_TRANSCRIPT_INO, offset: 0 });
        }
        return 0;
    }
    try {
        const stats = await handle.stat();
        const previous = cursors.get(sessionId);
        const start = previous && previous.ino === stats.ino && previous.offset <= stats.size
            ? previous.offset
            : 0;
        if (stats.size === start) {
            // Nothing was appended since the last read.
            cursors.set(sessionId, { ino: stats.ino, offset: start });
            return 0;
        }
        logger.debug(`[SESSION_SCANNER] Reading session file: ${expectedSessionFile} (bytes ${start}-${stats.size})`);
        const consumed = await readLinesFrom(handle, start, stats.size, parseLine, isCompleteLine);
        cursors.set(sessionId, { ino: stats.ino, offset: start + consumed });
    } catch (error) {
        logger.debug(`[SESSION_SCANNER] Could not read session file ${expectedSessionFile}: ${error}`);
        cursors.delete(sessionId);
    } finally {
        await handle.close();
    }
    return count;
}
