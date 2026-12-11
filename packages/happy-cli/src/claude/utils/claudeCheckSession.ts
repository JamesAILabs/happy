import { logger } from "@/ui/logger";
import { existsSync } from "node:fs";
import { forEachLineSync } from "./jsonlLines";
import { join } from "node:path";
import { getProjectPath } from "./path";

export function claudeCheckSession(sessionId: string, path: string) {
    const projectDir = getProjectPath(path);

    // Check if session id is in the project dir
    const sessionFile = join(projectDir, `${sessionId}.jsonl`);
    const sessionExists = existsSync(sessionFile);
    if (!sessionExists) {
        logger.debug(`[claudeCheckSession] Path ${sessionFile} does not exist`);
        return false;
    }

    // Check if session contains any messages with valid ID fields. The file is
    // walked line by line and the walk stops at the first good line: a long
    // session's transcript is too large to load as one string.
    let hasGoodMessage = false;
    let index = 0;
    try {
        forEachLineSync(sessionFile, (v) => {
            index++;
            if (!v.trim()) return true;  // Skip empty lines silently (not errors)

            try {
                const parsed = JSON.parse(v);
                // Accept sessions with any of these ID fields (different Claude Code versions)
                // Check for non-empty strings to handle edge cases robustly
                hasGoodMessage =
                    (typeof parsed.uuid === 'string' && parsed.uuid.length > 0) ||        // Claude Code 2.1.x
                    (typeof parsed.messageId === 'string' && parsed.messageId.length > 0) ||   // Older Claude Code
                    (typeof parsed.leafUuid === 'string' && parsed.leafUuid.length > 0);      // Summary lines
            } catch (e) {
                // Log parse errors for debugging (following project convention)
                logger.debug(`[claudeCheckSession] Malformed JSON at line ${index}:`, e);
            }
            return !hasGoodMessage;
        });
    } catch (e) {
        logger.debug(`[claudeCheckSession] Could not read ${sessionFile}:`, e);
        return false;
    }

    // Log final validation result for observability
    logger.debug(`[claudeCheckSession] Session ${sessionId}: ${hasGoodMessage ? 'valid' : 'invalid'}`);

    return hasGoodMessage;
}