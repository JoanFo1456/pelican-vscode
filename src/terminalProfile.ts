// Which console the "Pelican Console" terminal profile opens. No VS Code imports, so it is testable.
import { ServerTarget } from './servers';

export interface ProfileDeps {
    signedIn(): boolean;
    /** Offers to sign in and returns when that is over. */
    offerSignIn(): Promise<void>;
    /** The server of the focused console or active file, or the only open server folder. */
    current(): ServerTarget | undefined;
    pick(): Promise<ServerTarget | undefined>;
}

/** Undefined when the user backed out. */
export async function chooseConsole(deps: ProfileDeps): Promise<ServerTarget | undefined> {
    if (!deps.signedIn()) {
        await deps.offerSignIn();
        if (!deps.signedIn()) {
            return undefined;
        }
    }
    return deps.current() ?? (await deps.pick());
}
