export const CRAWLER_ID = 'TypeScriptTeam.jsts-chat-features';
/** Opening a built-in by id looks in the Marketplace, which does not serve built-ins. */
export const CRAWLER_QUERY = '@builtin jsts-chat-features';
const SILENCED = 'pelican.crawlNotice.never';
const SHOW = 'Open to Disable (Workspace)';

export interface NoticeDeps {
    likelyCause(): boolean;
    ask(message: string, ...buttons: string[]): PromiseLike<string | undefined>;
    showExtension(query: string): PromiseLike<unknown>;
    state: { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
}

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
