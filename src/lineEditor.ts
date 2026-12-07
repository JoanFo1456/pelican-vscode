// Local line editing for the console terminal. The input is kept on a single
// row (scrolled sideways) so server output can always be printed above it.

const PROMPT = '> ';
const CLEAR_LINE = '\r\x1b[2K';

/**
 * Removes control sequences from server output except colours. Game output is
 * untrusted: players can influence it, and terminals act on some sequences.
 */
export function sanitize(text: string): string {
    return text
        .replace(/\x1b\[[0-9;:]*m|\x1b(?:[\]P_^X][\s\S]*?(?:\x07|\x1b\\|$)|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])?/g, (sequence) =>
            /^\x1b\[[0-9;:]*m$/.test(sequence) ? sequence : '',
        )
        .replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]/g, '');
}

export class LineEditor {
    private chars: string[] = [];
    private cursor = 0;
    private history: string[] = [];
    private historyIndex = 0;
    private columns = 80;

    constructor(
        private readonly write: (text: string) => void,
        private readonly submit: (line: string) => void,
    ) {}

    resize(columns: number): void {
        this.columns = Math.max(10, columns);
        this.render();
    }

    /** Prints a line above the input. */
    print(text: string): void {
        const lines = text.replace(/[\r\n]+$/, '').split('\n');
        this.write(`${CLEAR_LINE}${lines.map((l) => l.replace(/\r/g, '')).join('\r\n')}\x1b[0m\r\n`);
        this.render();
    }

    render(): void {
        const width = this.columns - PROMPT.length - 1;
        const start = Math.max(0, this.cursor - width);
        const visible = this.chars.slice(start, start + width);
        const back = visible.length - (this.cursor - start);
        this.write(`${CLEAR_LINE}${PROMPT}${visible.join('')}${back > 0 ? `\x1b[${back}D` : ''}`);
    }

    input(data: string): void {
        // Terminals send keys as escape sequences; pasted text arrives as one chunk.
        const tokens = data.replace(/\x1b\[20[01]~/g, '').match(/\r\n|\x1b(?:\[[0-9;]*[~A-Za-z]|O[A-Za-z])|[\s\S]/gu) ?? [];
        for (const token of tokens) {
            this.key(token);
        }
        this.render();
    }

    private key(key: string): void {
        switch (key) {
            case '\r':
            case '\n':
            case '\r\n': {
                const line = this.chars.join('');
                this.render();
                this.write('\r\n');
                this.chars = [];
                this.cursor = 0;
                if (line && this.history.at(-1) !== line) {
                    this.history.push(line);
                }
                this.historyIndex = this.history.length;
                this.submit(line);
                break;
            }
            case '\x7f':
            case '\b':
                if (this.cursor > 0) {
                    this.chars.splice(--this.cursor, 1);
                }
                break;
            case '\x1b[3~':
                this.chars.splice(this.cursor, 1);
                break;
            case '\x1b[D':
                this.cursor = Math.max(0, this.cursor - 1);
                break;
            case '\x1b[C':
                this.cursor = Math.min(this.chars.length, this.cursor + 1);
                break;
            case '\x1b[H':
            case '\x1bOH':
            case '\x1b[1~':
            case '\x01':
                this.cursor = 0;
                break;
            case '\x1b[F':
            case '\x1bOF':
            case '\x1b[4~':
            case '\x05':
                this.cursor = this.chars.length;
                break;
            case '\x1b[A':
                this.recall(this.historyIndex - 1);
                break;
            case '\x1b[B':
                this.recall(this.historyIndex + 1);
                break;
            case '\x03':
            case '\x15':
                this.chars = [];
                this.cursor = 0;
                break;
            case '\x0c':
                this.write('\x1b[2J\x1b[3J\x1b[H');
                break;
            default:
                if (key >= ' ' && !key.startsWith('\x1b')) {
                    this.chars.splice(this.cursor++, 0, key);
                }
        }
    }

    private recall(index: number): void {
        if (index < 0 || index > this.history.length) {
            return;
        }
        this.historyIndex = index;
        this.chars = [...(this.history[index] ?? '')];
        this.cursor = this.chars.length;
    }
}
