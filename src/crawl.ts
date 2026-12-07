// Keeps whatever walks the workspace from spending the user's panel rate limit (256 a minute,
// shared with the browser). VS Code does not say who asks for a listing.

/** 'open' is a file being read, 'browse' a folder or its details. Saves and commands are not budgeted. */
export type Priority = 'open' | 'browse';

/** This many at once, then one each REFILL_MS: at most about 90 a minute. */
const BURST = 30;
const REFILL_MS = 1000;
/** Kept back so a file still opens at once while folders are queueing. */
const OPEN_RESERVE = 5;
/** Listings running at once, leaving room for everything else. */
const MAX_BROWSING = 2;
/** The oldest are given up beyond this. */
const MAX_QUEUED = 20;
/** Spacing while the panel reports that little of the limit is left. */
const BUSY_MS = 5000;

export class Dropped extends Error {
    constructor() {
        super('Too many folders are being read at once. Expand it again to retry.');
    }
}

interface Job {
    priority: Priority;
    start(): void;
    drop(): void;
}

export interface Ticket<T> {
    result: Promise<T>;
    /** Moves a waiting request up when something more urgent needs its answer. */
    promote(priority: Priority | 'now'): void;
}

export class ListingBudget {
    private tokens = BURST;
    private refilled = Date.now();
    private readonly queue: Job[] = [];
    private browsing = 0;
    private lastBrowse = 0;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly panel: { busy(): boolean } = { busy: () => false }) {}

    run<T>(priority: Priority, operation: () => Promise<T>): Ticket<T> {
        let job!: Job;
        const result = new Promise<T>((resolve, reject) => {
            job = {
                priority,
                start: () => {
                    const browse = job.priority === 'browse';
                    if (browse) {
                        this.browsing++;
                        this.lastBrowse = Date.now();
                    }
                    operation()
                        .finally(() => {
                            if (browse) {
                                this.browsing--;
                                this.pump();
                            }
                        })
                        .then(resolve, reject);
                },
                drop: () => reject(new Dropped()),
            };
        });
        this.queue.push(job);
        this.pump();
        while (this.queue.length > MAX_QUEUED) {
            const oldest = this.queue.findIndex((j) => j.priority === 'browse');
            this.queue.splice(Math.max(oldest, 0), 1)[0]!.drop();
        }
        const promote = (to: Priority | 'now') => {
            const at = this.queue.indexOf(job);
            if (at < 0) {
                return;
            }
            if (to === 'now') {
                this.queue.splice(at, 1);
                job.priority = 'open';
                job.start();
            } else if (to === 'open') {
                job.priority = 'open';
                this.pump();
            }
        };
        return { result, promote };
    }

    private pump(): void {
        clearTimeout(this.timer);
        const now = Date.now();
        const refill = Math.floor((now - this.refilled) / REFILL_MS);
        this.tokens = Math.min(BURST, this.tokens + refill);
        this.refilled = this.tokens === BURST ? now : this.refilled + refill * REFILL_MS;
        for (;;) {
            // Newest first: what was just clicked must not wait behind a crawl.
            let job = this.newest('open');
            if (job && this.tokens < 1) {
                break;
            }
            if (!job) {
                const resting = this.panel.busy() && now - this.lastBrowse < BUSY_MS;
                job = this.tokens > OPEN_RESERVE && this.browsing < MAX_BROWSING && !resting ? this.newest('browse') : undefined;
            }
            if (!job) {
                break;
            }
            this.queue.splice(this.queue.indexOf(job), 1);
            this.tokens--;
            job.start();
        }
        if (this.queue.length > 0) {
            this.timer = setTimeout(() => this.pump(), REFILL_MS / 2);
        }
    }

    private newest(priority: Priority): Job | undefined {
        for (let i = this.queue.length - 1; i >= 0; i--) {
            if (this.queue[i]!.priority === priority) {
                return this.queue[i];
            }
        }
        return undefined;
    }
}

/** This many different folders within WINDOW_MS is not a person clicking. */
const THRESHOLD = 24;
const WINDOW_MS = 10_000;
const QUIET_MS = 30_000;
/** Asking again this long after a refusal is taken to be the user expanding the folder. */
const RETRY_AFTER_MS = 1000;
/** Folders this deep are refused too while a crawl runs. */
const DEEP = 3;

export interface Crawl {
    samples: string[];
    count: number;
    ms: number;
}

export class CrawlGuard {
    private recent: { path: string; at: number }[] = [];
    private readonly refused = new Map<string, number>();
    private crawlingUntil = 0;

    constructor(
        private readonly skip: () => string[],
        private readonly detected: (crawl: Crawl) => void,
    ) {}

    /** Records a folder about to be fetched. True when it should not be, for now. */
    refuses(path: string): boolean {
        const now = Date.now();
        this.recent = this.recent.filter((r) => now - r.at < WINDOW_MS);
        const fresh = !this.recent.some((r) => r.path === path);
        if (fresh) {
            this.recent.push({ path, at: now });
        }
        if (now >= this.crawlingUntil) {
            this.refused.clear();
            if (this.recent.length < THRESHOLD) {
                return false;
            }
            this.crawlingUntil = now + QUIET_MS;
            const heavy = this.recent.filter((r) => this.heavy(r.path));
            this.detected({
                samples: (heavy.length ? heavy : this.recent).slice(-5).map((r) => r.path),
                count: this.recent.length,
                ms: now - this.recent[0]!.at,
            });
        } else if (fresh) {
            this.crawlingUntil = now + QUIET_MS;
        }
        if (!this.heavy(path)) {
            return false;
        }
        const before = this.refused.get(path);
        if (before !== undefined && now - before >= RETRY_AFTER_MS) {
            return false;
        }
        this.refused.set(path, before ?? now);
        return true;
    }

    private heavy(path: string): boolean {
        const parts = path.split('/').filter(Boolean);
        const skip = this.skip();
        return parts.length >= DEEP || parts.some((part) => skip.includes(part));
    }
}
