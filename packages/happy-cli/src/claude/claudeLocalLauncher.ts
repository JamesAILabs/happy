import { logger } from "@/ui/logger";
import { claudeLocal, ExitCodeError } from "./claudeLocal";
import { Session } from "./session";
import { Future } from "@/utils/future";
import { createSessionScanner } from "./utils/sessionScanner";
import { launchFailureMessage } from "./utils/launchFailureMessage";
import { RawJSONLines } from "./types";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { getProjectPath } from "./utils/path";
import { findOtherSessionHoldingClaudeHistory } from "@/resume/findSessionForClaudeResume";

/**
 * The model a main-thread assistant turn of this launch ran on, from the local transcript.
 * Entries written before [since] are replayed history (`--continue`, a reconnect): they
 * still reach the chat, but name the model an earlier run used.
 */
function localTurnModel(message: RawJSONLines, since: number): string | undefined {
    if (message.type !== 'assistant' || message.isSidechain === true) return undefined;
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    if (typeof timestamp !== 'string' || !(Date.parse(timestamp) >= since)) return undefined;
    const model = message.message?.model;
    return model && model !== '<synthetic>' ? model : undefined;
}

/** Whether a turn's model is the one already published; transcripts drop a `[1m]` suffix. */
function isPublishedModel(published: string | undefined, model: string): boolean {
    return published !== undefined && published.replace(/\[1m\]$/i, '') === model;
}

export type LauncherResult = { type: 'switch' } | { type: 'exit', code: number };

export async function claudeLocalLauncher(session: Session): Promise<LauncherResult> {

    let scannerMessageChain = Promise.resolve();
    let lastTurnModel: string | undefined;
    const launchedAt = Date.now();

    // Create scanner
    const scannerEnv = { ...process.env, ...session.claudeEnvVars };
    const scanner = await createSessionScanner({
        sessionId: session.sessionId,
        workingDirectory: session.path,
        env: scannerEnv,
        onMessage: (message) => { 
            // Block SDK summary messages - we generate our own
            if (message.type !== 'summary') {
                // The terminal can switch models (/model): publish what local turns run,
                // so an unpicked app composer shows and sends that model, not a stale one.
                const model = localTurnModel(message, launchedAt);
                if (model && model !== lastTurnModel) {
                    lastTurnModel = model;
                    session.client.updateMetadata((metadata) => isPublishedModel(metadata.currentModelCode, model)
                        ? metadata
                        : { ...metadata, currentModelCode: model });
                }
                scannerMessageChain = scannerMessageChain.then(async () => {
                    try {
                        await session.client.sendClaudeSessionMessageFromLocalTranscript(message);
                    } catch (error) {
                        logger.debug('[local]: failed to send Claude transcript message', error);
                    }
                });
            }
        }
    });
    
    // Register callback to notify scanner when session ID is found via hook
    // This is important for --continue/--resume where session ID is not known upfront
    //
    // When this launch reattached to an existing Happy session, the first
    // transcript announced is the resumed one and the server already has all of
    // it: mark what is on disk as processed instead of sending it again. Later
    // announcements (/clear, compaction) are new transcripts and sync in full.
    let historyAlreadySynced = session.reattachedHappySession;
    let lastAnnouncedSessionId: string | null = null;
    let announceChain: Promise<void> = Promise.resolve();
    const announceSession = (sessionId: string) => {
        // The hook reports a session both through the session callback and
        // directly; the scanner must see it once, or the second report would
        // start a full read while the first is still marking history.
        if (sessionId === lastAnnouncedSessionId) {
            return;
        }
        lastAnnouncedSessionId = sessionId;
        const reattached = historyAlreadySynced;
        historyAlreadySynced = false;
        // Announcements reach the scanner in the order the hook made them.
        announceChain = announceChain.then(async () => {
            let treatExistingAsProcessed = reattached;
            if (!treatExistingAsProcessed) {
                // `/resume` inside Claude: this launch's Happy session cannot
                // be swapped for the one that holds the conversation, but a
                // history the account already has is not uploaded again.
                const holder = await sessionHoldingExistingTranscript(sessionId);
                if (holder) {
                    logger.debug(`[local]: Claude session ${sessionId} is already in Happy session ${holder}; not replaying its history`);
                    treatExistingAsProcessed = true;
                }
            }
            await scanner.onNewSession(sessionId, { treatExistingAsProcessed });
        }).catch((error) => {
            logger.debug('[local]: failed to announce Claude session to the scanner', error);
        });
    };
    /** The other Happy session that already holds this transcript, if it has content and one exists. */
    const sessionHoldingExistingTranscript = async (sessionId: string): Promise<string | null> => {
        if (process.env.HAPPY_NO_SESSION_REUSE === '1') {
            return null;
        }
        try {
            // A new Claude session has no transcript yet: nothing to replay,
            // so no reason to ask the server.
            const transcript = join(getProjectPath(session.path, scannerEnv), `${sessionId}.jsonl`);
            if ((await stat(transcript)).size === 0) {
                return null;
            }
        } catch {
            return null;
        }
        return findOtherSessionHoldingClaudeHistory({
            claudeSessionId: sessionId,
            path: session.path,
            excludeSessionId: session.client.sessionId,
        });
    };
    const scannerSessionCallback = (sessionId: string) => {
        void announceSession(sessionId);
    };
    session.addSessionFoundCallback(scannerSessionCallback);


    // Handle abort
    let exitReason: LauncherResult | null = null;
    let switchRequested = false;
    const processAbortController = new AbortController();
    let exutFuture = new Future<void>();
    try {
        async function abort() {

            // Send abort signal
            if (!processAbortController.signal.aborted) {
                processAbortController.abort();
            }

            // Await full exit
            await exutFuture.promise;
        }

        async function doAbort() {
            logger.debug('[local]: doAbort');
            session.onAbort();

            // Switching to remote mode
            if (!exitReason) {
                exitReason = { type: 'switch' };
            }

            session.client.closeClaudeSessionTurn('cancelled');

            // Reset sent messages
            session.queue.reset();

            // Abort
            await abort();
        }

        async function doSwitch() {
            logger.debug('[local]: doSwitch');
            switchRequested = true;
            if (!processAbortController.signal.aborted) {
                processAbortController.abort();
            }
        }

        // When to abort
        session.client.rpcHandlerManager.registerHandler('abort', doAbort); // Abort current process, clean queue and switch to remote mode
        session.client.rpcHandlerManager.registerHandler('switch', doSwitch); // When user wants to switch to remote mode
        session.queue.setOnMessage((_message: string, _mode) => {
            // Remote messages request control from the app. Stop local Claude
            // so queued app messages can be picked up by remote mode now.
            void doSwitch();
        });

        // Exit if there are messages in the queue
        if (session.queue.size() > 0) {
            return { type: 'switch' };
        }

        // Handle session start
        const handleSessionStart = (sessionId: string) => {
            session.onSessionFound(sessionId);
            void announceSession(sessionId);
        }

        // Run local mode
        while (true) {
            // If we already have an exit reason, return it
            if (exitReason) {
                return exitReason;
            }

            // Launch
            logger.debug('[local]: launch');
            try {
                await claudeLocal({
                    path: session.path,
                    sessionId: session.sessionId,
                    onSessionFound: handleSessionStart,
                    onThinkingChange: session.onThinkingChange,
                    abort: processAbortController.signal,
                    claudeEnvVars: session.claudeEnvVars,
                    claudeArgs: session.claudeArgs,
                    model: session.model,
                    mcpServers: session.mcpServers,
                    allowedTools: session.allowedTools,
                    hookSettingsPath: session.hookSettingsPath,
                    sandboxConfig: session.sandboxConfig,
                });

                // Consume one-time Claude flags after spawn
                // For example we don't want to pass --resume flag after first spawn
                session.consumeOneTimeFlags();

                // Normal exit
                if (!exitReason) {
                    session.client.closeClaudeSessionTurn('completed');
                    exitReason = (switchRequested || session.queue.size() > 0)
                        ? { type: 'switch' }
                        : { type: 'exit', code: 0 };
                    break;
                }
            } catch (e) {
                logger.debug('[local]: launch error', e);
                // If Claude exited with non-zero exit code, propagate it
                if (e instanceof ExitCodeError) {
                    if (exitReason) {
                        break; // preserve existing exit reason (e.g. switch intent) — SIGTERM is expected
                    }
                    if (switchRequested || session.queue.size() > 0) {
                        session.client.closeClaudeSessionTurn('failed');
                        exitReason = { type: 'switch' };
                        break;
                    }
                    session.client.closeClaudeSessionTurn('failed');
                    exitReason = { type: 'exit', code: e.exitCode };
                    break;
                }
                if (!exitReason) {
                    session.client.sendSessionEvent({ type: 'message', message: launchFailureMessage(e) });
                    continue;
                } else {
                    break;
                }
            }
            logger.debug('[local]: launch done');
        }
    } finally {

        // Resolve future
        exutFuture.resolve(undefined);

        // Set handlers to no-op
        session.client.rpcHandlerManager.registerHandler('abort', async () => { });
        session.client.rpcHandlerManager.registerHandler('switch', async () => { });
        session.queue.setOnMessage(null);
        
        // Remove session found callback
        session.removeSessionFoundCallback(scannerSessionCallback);

        // Cleanup
        await scanner.cleanup();
        await scannerMessageChain;
    }

    // Return
    return exitReason || { type: 'exit', code: 0 };
}
