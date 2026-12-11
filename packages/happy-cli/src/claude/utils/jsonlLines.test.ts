import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forEachLineSync, readLinesFrom } from './jsonlLines';

describe('jsonlLines', () => {
    let dir: string;
    beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'jsonl-lines-')); });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    // Lines longer than the 8 MB read chunk, with multi-byte characters, so
    // lines and UTF-8 sequences straddle chunk boundaries.
    const big = (tag: string) => JSON.stringify({ tag, body: '中文é'.repeat(1_300_000) });

    it('forEachLineSync yields every line across chunk boundaries and the unterminated tail', async () => {
        const lines = [big('a'), '{"x":1}', big('b'), '', '{"last":true}'];
        const file = join(dir, 'a.jsonl');
        await writeFile(file, lines.join('\n'));
        const seen: string[] = [];
        forEachLineSync(file, (l) => { seen.push(l); });
        expect(seen).toEqual(lines);
    });

    it('forEachLineSync stops when the callback returns false', async () => {
        const file = join(dir, 'b.jsonl');
        await writeFile(file, '1\n2\n3\n');
        const seen: string[] = [];
        forEachLineSync(file, (l) => { seen.push(l); return l !== '2'; });
        expect(seen).toEqual(['1', '2']);
    });

    it('readLinesFrom leaves an incomplete last line and takes a complete one', async () => {
        const file = join(dir, 'c.jsonl');
        const head = big('a') + '\n{"x":1}\n';
        await writeFile(file, head + '{"half":');
        const handle = await open(file, 'r');
        try {
            const size = (await handle.stat()).size;
            const seen: string[] = [];
            const complete = (t: string) => { try { JSON.parse(t); return true; } catch { return false; } };
            const consumed = await readLinesFrom(handle, 0, size, (l) => { seen.push(l); }, complete);
            expect(consumed).toBe(Buffer.byteLength(head));
            expect(seen).toEqual([big('a'), '{"x":1}']);

            await writeFile(file, head + '{"half":2}');
            const size2 = (await handle.stat()).size;
            const more: string[] = [];
            const consumed2 = await readLinesFrom(handle, consumed, size2, (l) => { more.push(l); }, complete);
            expect(consumed + consumed2).toBe(size2);
            expect(more).toEqual(['{"half":2}']);
        } finally {
            await handle.close();
        }
    });
});
