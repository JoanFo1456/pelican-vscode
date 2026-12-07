// Offers help with the one known folder crawler. Independent of the VS Code API so it can be tested.

/** VS Code's built-in extension that reads every folder of a trusted workspace while telemetry is on. */
export const CRAWLER_ID = 'TypeScriptTeam.jsts-chat-features';
/** Searches the local built-ins: opening by id looks in the Marketplace, which does not serve built-ins. */
export const CRAWLER_QUERY = '@builtin jsts-chat-features';
const SILENCED = 'pelican.crawlNotice.never';
/** No command disables one extension, so the user does it there; the button must not promise more. */
const SHOW = 'Open to Disable (Workspace)';

export interface NoticeDeps {
    /** Installed, enabled, and in the conditions under which it scans. */
    likelyCause(): boolean;
    ask(message: string, ...buttons: string[]): PromiseLike<string | undefined>;
    showExtension(query: string): PromiseLike<unknown>;
    state: { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
}

/** Call on every detected crawl; it speaks at most once. */
export function crawlNotice(deps: NoticeDeps): () => Promise<void> {
    let shown = false;
    return async () => {
        if (shown || deps.state.get<boolean>(SILENCED) || !deps.likelyCause()) {
            return;
        }
        shown = true;
        const answer = await deps.ask(
            'VS Code\'s built-in "JS/TS Chat Features" is reading every folder of your server. To stop it here only, open it and choose "Disable (Workspace)" from its gear menu.',
            SHOW,
            'Keep It',
            "Don't Ask Again",
        );
        if (answer === SHOW) {
            await deps.showExtension(CRAWLER_QUERY);
        } else if (answer === "Don't Ask Again") {
            await deps.state.update(SILENCED, true);
        }
    };
}
