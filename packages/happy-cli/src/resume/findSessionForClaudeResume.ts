import axios from 'axios';

import { decodeBase64, decrypt } from '@/api/encryption';
import { configuration } from '@/configuration';
import { readPersistedSessions } from '@/persistence';
import { logger } from '@/ui/logger';

import { ResumableMetadataSchema, type ReconnectableHappySession } from './resolveHappySession';

type ServerSession = {
    id: string;
    active: boolean;
    metadata: string;
    metadataVersion: number;
    agentStateVersion: number;
    seq: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Claude session id of an explicit `--resume <id>` / `-r <id>`.
 *
 * `--continue`, a bare `--resume` (the interactive picker) and
 * `--fork-session` do not name the transcript this launch will append to, so
 * they never reuse a Happy session.
 */
export function explicitClaudeResumeId(claudeArgs: string[] | undefined): string | null {
    if (!claudeArgs || claudeArgs.includes('--fork-session')) {
        return null;
    }
    for (let i = 0; i < claudeArgs.length; i++) {
        const arg = claudeArgs[i];
        if (arg === '--resume' || arg === '-r') {
            const value = claudeArgs[i + 1];
            return value && UUID.test(value) ? value : null;
        }
        if (arg.startsWith('--resume=')) {
            const value = arg.slice('--resume='.length);
            return UUID.test(value) ? value : null;
        }
    }
    return null;
}

function isProcessAlive(pid: unknown): boolean {
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}

/**
 * Pick the Happy session a `claude --resume <id>` launch should reattach to.
 *
 * Pure selection over already-decrypted candidates so it can be tested without
 * a server: the session must have recorded this Claude session id and this
 * working directory, must not be attached to a live process (the server's
 * `active`, or the pid that last owned it on this machine), and the most
 * recently started one wins.
 */
export function pickReusableSession<T extends {
    active: boolean;
    claudeSessionId?: string;
    path: string;
    ownerAlive: boolean;
    savedAt: number;
}>(candidates: T[], claudeSessionId: string, path: string): T | null {
    let best: T | null = null;
    for (const candidate of candidates) {
        if (candidate.claudeSessionId !== claudeSessionId || candidate.path !== path) continue;
        if (candidate.active || candidate.ownerAlive) continue;
        if (!best || candidate.savedAt > best.savedAt) best = candidate;
    }
    return best;
}

/**
 * Find the Happy session that already holds the conversation of a Claude
 * session being resumed from the terminal, so `happy --resume <claude-id>`
 * continues that chat instead of creating a new one and replaying the whole
 * transcript into it.
 *
 * Only sessions whose encryption key is in the local session store can be
 * reused. The store does not track the Claude session id (it is written once,
 * before Claude has started), so the id is read from the server's metadata.
 * Any failure returns null and the launch creates a fresh session as before.
 */
export async function findSessionForClaudeResume(opts: {
    claudeSessionId: string;
    path: string;
    token: string;
}): Promise<ReconnectableHappySession | null> {
    const local = readPersistedSessions();
    if (Object.keys(local).length === 0) {
        return null;
    }

    let serverSessions: ServerSession[];
    try {
        const response = await axios.get(`${configuration.serverUrl}/v1/sessions`, {
            headers: {
                Authorization: `Bearer ${opts.token}`,
                'X-Happy-Client': `cli-coding-session/${configuration.currentCliVersion}`,
            },
            timeout: 10_000,
        });
        serverSessions = (response.data as { sessions?: ServerSession[] }).sessions ?? [];
    } catch (error) {
        logger.debug('[RESUME] Could not list Happy sessions; starting a new one', error);
        return null;
    }

    const candidates: Array<ReconnectableHappySession & {
        claudeSessionId?: string;
        path: string;
        ownerAlive: boolean;
        savedAt: number;
    }> = [];
    for (const serverSession of serverSessions) {
        const record = local[serverSession.id];
        if (!record) continue;
        try {
            const encryptionKey = decodeBase64(record.encryptionKey);
            const parsed = ResumableMetadataSchema.safeParse(
                decrypt(encryptionKey, record.encryptionVariant, decodeBase64(serverSession.metadata)),
            );
            if (!parsed.success) continue;
            candidates.push({
                id: serverSession.id,
                active: serverSession.active,
                metadata: parsed.data as ReconnectableHappySession['metadata'],
                seq: serverSession.seq,
                metadataVersion: serverSession.metadataVersion,
                agentStateVersion: serverSession.agentStateVersion,
                encryptionKey,
                encryptionVariant: record.encryptionVariant,
                claudeSessionId: parsed.data.claudeSessionId,
                path: parsed.data.path,
                ownerAlive: isProcessAlive(record.metadata?.hostPid),
                savedAt: record.savedAt,
            });
        } catch {
            continue;
        }
    }

    const picked = pickReusableSession(candidates, opts.claudeSessionId, opts.path);
    if (!picked) {
        return null;
    }
    const { claudeSessionId: _claudeSessionId, path: _path, ownerAlive: _ownerAlive, savedAt: _savedAt, ...session } = picked;
    return session;
}
