import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";

/**
 * Transcripts of long sessions grow past V8's maximum string length (about
 * 512 MB), so they can never be turned into one string: `readFile(path,
 * 'utf-8')` throws ERR_STRING_TOO_LONG, and holding the whole file doubles
 * memory long before that. These helpers walk a JSONL file in bounded pieces.
 */
const CHUNK_BYTES = 8 * 1024 * 1024;
/** A single line longer than this is skipped rather than buffered. */
const MAX_LINE_BYTES = 256 * 1024 * 1024;

const NEWLINE = 0x0a;

/**
 * Splits a byte stream into lines without ever decoding more than one line's
 * worth of pending bytes. Lines are cut on the newline byte, which never
 * occurs inside a multi-byte UTF-8 sequence, so each line decodes cleanly.
 */
class LineSplitter {
    private pending: Buffer[] = [];
    private pendingBytes = 0;
    private skipping = false;

    /** Feed bytes; `onLine` gets each complete line and may return false to stop. */
    push(chunk: Buffer, onLine: (line: string) => boolean | void): boolean {
        let start = 0;
        while (start < chunk.length) {
            const newline = chunk.indexOf(NEWLINE, start);
            if (newline === -1) {
                this.hold(chunk.subarray(start));
                return true;
            }
            const piece = chunk.subarray(start, newline);
            start = newline + 1;
            if (this.skipping) {
                this.skipping = false;
                continue;
            }
            const line = this.pendingBytes === 0
                ? piece.toString('utf-8')
                : Buffer.concat([...this.pending, piece]).toString('utf-8');
            this.pending = [];
            this.pendingBytes = 0;
            if (onLine(line) === false) {
                return false;
            }
        }
        return true;
    }

    private hold(piece: Buffer) {
        if (this.skipping) {
            return;
        }
        if (this.pendingBytes + piece.length > MAX_LINE_BYTES) {
            this.pending = [];
            this.pendingBytes = 0;
            this.skipping = true;
            return;
        }
        // Copy: the caller reuses its read buffer.
        this.pending.push(Buffer.from(piece));
        this.pendingBytes += piece.length;
    }

    /** Bytes after the last newline (empty while an oversized line is being skipped). */
    tail(): Buffer {
        return this.skipping ? Buffer.alloc(0) : Buffer.concat(this.pending);
    }

    /** Bytes received after the last newline, including a skipped oversized line. */
    get hasUnterminatedBytes(): boolean {
        return this.skipping || this.pendingBytes > 0;
    }
}

/**
 * Call `onLine` for every line of a file, reading it in bounded chunks.
 * Return false from `onLine` to stop early. A last line without a trailing
 * newline is delivered too.
 */
export function forEachLineSync(path: string, onLine: (line: string) => boolean | void): void {
    const fd = openSync(path, 'r');
    try {
        const size = fstatSync(fd).size;
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(size, 1)));
        const splitter = new LineSplitter();
        let position = 0;
        while (position < size) {
            const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
            if (bytesRead === 0) break;
            position += bytesRead;
            if (!splitter.push(buffer.subarray(0, bytesRead), onLine)) return;
        }
        const tail = splitter.tail();
        if (tail.length > 0) {
            onLine(tail.toString('utf-8'));
        }
    } finally {
        closeSync(fd);
    }
}

/**
 * Read the lines in `[start, end)` of an open file in bounded chunks.
 *
 * Returns how many bytes were consumed: up to and including the last newline,
 * plus a final unterminated line when `acceptTail` says it is complete (it is
 * then delivered to `onLine`). Bytes of a line still being written are left
 * for the next call.
 */
export async function readLinesFrom(
    handle: FileHandle,
    start: number,
    end: number,
    onLine: (line: string) => void,
    acceptTail: (tail: string) => boolean,
): Promise<number> {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(end - start, 1)));
    const splitter = new LineSplitter();
    let position = start;
    let consumed = 0;
    while (position < end) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
        if (bytesRead === 0) break; // Truncated while reading; the caller starts over next time.
        position += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        splitter.push(chunk, (line) => { onLine(line); });
        const lastNewline = chunk.lastIndexOf(NEWLINE);
        if (lastNewline !== -1) {
            consumed = position - bytesRead + lastNewline + 1 - start;
        }
    }
    if (splitter.hasUnterminatedBytes) {
        const tail = splitter.tail();
        const text = tail.toString('utf-8');
        if (tail.length > 0 && text.trim() !== '' && acceptTail(text)) {
            onLine(text);
            consumed = position - start;
        } else if (text.trim() === '' && tail.length > 0) {
            consumed = position - start;
        }
    }
    return consumed;
}
