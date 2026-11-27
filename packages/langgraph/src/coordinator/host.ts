/**
 * What the coordinator may do, as an interface the app implements (the app's `coordinator` feature). The package
 * knows nothing of the app: every call goes through here, and the app checks the coordinator's reach on each one.
 * A refused call throws; the graph sees the error as the tool's answer and never a silent skip.
 */

/** An account the coordinator may see, and what it may do there. */
export interface CoordinatorAccount {
    readonly id: string;
    readonly label: string;
    /** "claude", "codex". */
    readonly provider: string;
    readonly mayRead: boolean;
    readonly mayAct: boolean;
}

/** A chat, as the coordinator sees it. */
export interface CoordinatorChat {
    readonly chatId: string;
    readonly accountId: string;
    readonly title: string;
    /** Its folder; undefined for a chat with no folder. */
    readonly folder: string | undefined;
    readonly status: "idle" | "running" | "waiting" | "failed" | "closed";
}

/** One message of a chat: yours (or sent as yours), or the agent's. */
export interface CoordinatorChatMessage {
    readonly from: "you" | "agent";
    readonly text: string;
}

/** A file a chat's agent changed, with its lines put in and taken out; `reverted` once it was put back as it was. */
export interface CoordinatorChangedFile {
    /** As the app shows it: relative to the chat's folder when inside it. */
    readonly path: string;
    readonly insertions: number;
    readonly deletions: number;
    readonly reverted: boolean;
}

/** How a turn the coordinator waited for ended, with the agent's last reply. */
export interface CoordinatorTurnEnd {
    readonly status: "completed" | "failed" | "interrupted" | "timedOut";
    readonly reply: string;
}

export interface CoordinatorHost {
    listAccounts(): Promise<readonly CoordinatorAccount[]>;
    listChats(input: {readonly accountId?: string | undefined; readonly limit?: number | undefined}): Promise<readonly CoordinatorChat[]>;
    readChat(input: {readonly chatId: string; readonly last?: number | undefined}): Promise<{readonly chat: CoordinatorChat; readonly messages: readonly CoordinatorChatMessage[]}>;
    /** The files a chat's agent changed with its file tools, newest first. Changes made by shell commands are not among them. */
    filesChanged(input: {readonly chatId: string}): Promise<{readonly chat: CoordinatorChat; readonly files: readonly CoordinatorChangedFile[]}>;
    /** Starts a chat in the mode that asks first, or in another mode its reach on that account allows; any other is refused. */
    startChat(input: {readonly accountId: string; readonly folder?: string | undefined; readonly model?: string | undefined; readonly mode?: string | undefined}): Promise<CoordinatorChat>;
    /** Sends a message to a chat as you: the agent cannot tell it from one you typed. */
    sendAsYou(input: {readonly chatId: string; readonly text: string}): Promise<void>;
    /** Waits for the chat's turn to end, and returns how it ended with the agent's last reply. */
    waitForTurn(input: {readonly chatId: string; readonly timeoutSeconds?: number | undefined}): Promise<CoordinatorTurnEnd>;
    stopTurn(input: {readonly chatId: string}): Promise<{readonly stopped: boolean}>;
    /** Puts a question to you, in the app's Needs you, and resolves with your answer. */
    askYou(input: {readonly question: string; readonly options?: readonly string[] | undefined}): Promise<{readonly answer: string}>;
    /** Runs a playbook as a run of its own, which you can follow and answer in the app; resolves with how it ended. */
    runPlaybook?(input: {readonly id: string; readonly input: Record<string, unknown>}): Promise<unknown>;
}
