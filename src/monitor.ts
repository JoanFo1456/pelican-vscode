// Keeps the state of the servers open in this window current. No VS Code imports, so it is testable.
import { ApiError } from './api';
import { sameServer, ServerRef } from './servers';

/** The panel caches resource usage for 20 seconds, and the rate limit is shared with file access. */
export const POLL_MS = 30_000;

export interface MonitorOptions {
    fetch(server: ServerRef): Promise<string>;
    changed(server: ServerRef, state: string): void;
    /** False skips a round, for example while the window is in the background. */
    active(): boolean;
}

export class StateMonitor {
    private targets: ServerRef[] = [];
    private readonly states = new Map<string, string>();
    /** Until when a polled value may not replace a newer one. */
    private readonly held = new Map<string, number>();
    private timer?: ReturnType<typeof setTimeout>;
    private polling = false;
    private pausedUntil = 0;
    private polledAt = -POLL_MS;
    private disposed = false;

    constructor(private readonly options: MonitorOptions) {}

    state(server: ServerRef): string | undefined {
        return this.states.get(key(server));
    }

    setTargets(targets: ServerRef[]): void {
        const added = targets.some((t) => !this.targets.some((old) => sameServer(old, t)));
        this.targets = targets;
        if (targets.length === 0) {
            this.stop();
        } else if (added) {
            void this.poll();
        }
    }

    /** A live value from a console or a power action; fresher than the panel's cache. */
    report(server: ServerRef, state: string): void {
        this.held.set(key(server), Date.now() + POLL_MS);
        this.set(server, state);
    }

    /** Polls only if the last answer is old, for events that may repeat quickly. */
    async refresh(): Promise<void> {
        if (Date.now() - this.polledAt >= POLL_MS) {
            await this.poll();
        }
    }

    async poll(): Promise<void> {
        if (this.polling || this.disposed || this.targets.length === 0) {
            return;
        }
        this.stop();
        this.polling = true;
        try {
            if (this.options.active() && Date.now() >= this.pausedUntil) {
                this.polledAt = Date.now();
                for (const target of this.targets) {
                    let state: string;
                    try {
                        state = await this.options.fetch(target);
                    } catch (error) {
                        if (error instanceof ApiError && error.status === 429) {
                            this.pausedUntil = Date.now() + (error.retryAfter ?? 60) * 1000;
                            break;
                        }
                        state = 'unknown';
                    }
                    if (!this.disposed && Date.now() >= (this.held.get(key(target)) ?? 0)) {
                        this.set(target, state);
                    }
                }
            }
        } finally {
            this.polling = false;
            if (!this.disposed && this.targets.length > 0) {
                this.timer = setTimeout(() => void this.poll(), POLL_MS);
            }
        }
    }

    dispose(): void {
        this.disposed = true;
        this.stop();
    }

    private set(server: ServerRef, state: string): void {
        this.states.set(key(server), state);
        this.options.changed(server, state);
    }

    private stop(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
    }
}

function key(server: ServerRef): string {
    return `${server.panel}/${server.uuid}`;
}
