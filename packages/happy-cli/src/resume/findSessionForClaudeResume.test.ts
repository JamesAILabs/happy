import { describe, expect, it } from 'vitest';

import { explicitClaudeResumeId, pickReusableSession, pickSessionHoldingHistory } from './findSessionForClaudeResume';

const CLAUDE_ID = '59ab576d-159d-4343-97ed-4613b37e6171';

describe('explicitClaudeResumeId', () => {
    it('reads the id of --resume, -r and --resume=', () => {
        expect(explicitClaudeResumeId(['--dangerously-skip-permissions', '--resume', CLAUDE_ID])).toBe(CLAUDE_ID);
        expect(explicitClaudeResumeId(['-r', CLAUDE_ID])).toBe(CLAUDE_ID);
        expect(explicitClaudeResumeId([`--resume=${CLAUDE_ID}`])).toBe(CLAUDE_ID);
    });

    it('ignores launches that do not name the transcript they append to', () => {
        expect(explicitClaudeResumeId(undefined)).toBeNull();
        expect(explicitClaudeResumeId(['--continue'])).toBeNull();
        expect(explicitClaudeResumeId(['--resume'])).toBeNull();
        expect(explicitClaudeResumeId(['--resume', '--verbose'])).toBeNull();
        expect(explicitClaudeResumeId(['--resume', CLAUDE_ID, '--fork-session'])).toBeNull();
    });
});

describe('pickReusableSession', () => {
    const base = { active: false, claudeSessionId: CLAUDE_ID, path: '/repo', ownerAlive: false, savedAt: 1 };

    it('picks the most recently started match', () => {
        const picked = pickReusableSession([
            { ...base, id: 'old', savedAt: 1 },
            { ...base, id: 'new', savedAt: 5 },
            { ...base, id: 'other-claude', claudeSessionId: 'x', savedAt: 9 },
            { ...base, id: 'other-path', path: '/elsewhere', savedAt: 9 },
        ], CLAUDE_ID, '/repo');
        expect(picked?.id).toBe('new');
    });

    it('never takes a session that is still attached to a process', () => {
        expect(pickReusableSession([
            { ...base, id: 'server-active', active: true },
            { ...base, id: 'local-owner-alive', ownerAlive: true },
        ], CLAUDE_ID, '/repo')).toBeNull();
    });

    it('returns null when nothing matches', () => {
        expect(pickReusableSession([], CLAUDE_ID, '/repo')).toBeNull();
    });
});

describe('pickSessionHoldingHistory', () => {
    const base = { claudeSessionId: CLAUDE_ID, path: '/repo', seq: 10, savedAt: 1 };

    it('finds another session with this conversation, live or not', () => {
        expect(pickSessionHoldingHistory([
            { ...base, id: 'current', savedAt: 9 },
            { ...base, id: 'older', savedAt: 1 },
            { ...base, id: 'newer', savedAt: 5 },
        ], CLAUDE_ID, '/repo', 'current')?.id).toBe('newer');
    });

    it('ignores the current session, empty sessions and other conversations', () => {
        expect(pickSessionHoldingHistory([
            { ...base, id: 'current' },
            { ...base, id: 'empty', seq: 0 },
            { ...base, id: 'other-claude', claudeSessionId: 'x' },
            { ...base, id: 'other-path', path: '/elsewhere' },
        ], CLAUDE_ID, '/repo', 'current')).toBeNull();
    });
});
