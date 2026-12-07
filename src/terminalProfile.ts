import { ServerTarget } from './servers';

export interface ProfileDeps {
    signedIn(): boolean;
    offerSignIn(): Promise<void>;
    current(): ServerTarget | undefined;
    pick(): Promise<ServerTarget | undefined>;
}

export async function chooseConsole(deps: ProfileDeps): Promise<ServerTarget | undefined> {
    if (!deps.signedIn()) {
        await deps.offerSignIn();
        if (!deps.signedIn()) {
            return undefined;
        }
    }
    return deps.current() ?? (await deps.pick());
}
