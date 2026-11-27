import type {BaseCallbackHandler} from "@langchain/core/callbacks/base";
import {ChatOpenAI} from "@langchain/openai";
import OpenAI from "openai";

/**
 * Where the coordinator's model is reached. Set in code, never taken from the environment, so a variable such as
 * OPENAI_BASE_URL in the shell that started the app cannot send the key or the chats' text anywhere else.
 */
export const OPENAI_ADDRESS = "https://api.openai.com/v1";

/** The coordinator's model unless another is chosen in its settings. */
export const DEFAULT_COORDINATOR_MODEL = "gpt-6.2-sol";

export interface CoordinatorModelOptions {
    /** Handed over explicitly: the client never reads OPENAI_API_KEY. */
    readonly apiKey: string;
    readonly model?: string | undefined;
    /** For tests: how requests are sent. */
    readonly fetch?: typeof globalThis.fetch | undefined;
    /** Told of every call, as a RunRecorder is to count a run's tokens. */
    readonly callbacks?: readonly BaseCallbackHandler[] | undefined;
}

const refuseEmptyKey = (apiKey: string): void => {
    if (apiKey.trim() === "") {
        throw new Error("The coordinator needs an OpenAI API key.");
    }
};

/** The coordinator's model, on OpenAI's own address with the key it is given, and nothing from the environment. */
export function createCoordinatorModel({apiKey, model, fetch, callbacks}: CoordinatorModelOptions): ChatOpenAI {
    refuseEmptyKey(apiKey);
    return new ChatOpenAI({
        apiKey,
        model: model ?? DEFAULT_COORDINATOR_MODEL,
        useResponsesApi: true,
        callbacks: [...(callbacks ?? [])],
        configuration: {baseURL: OPENAI_ADDRESS, organization: null, project: null, fetch},
    });
}

/** The chat models the key can use, by id, for the coordinator's settings. */
export async function listCoordinatorModels({apiKey, fetch}: Omit<CoordinatorModelOptions, "model" | "callbacks">): Promise<string[]> {
    refuseEmptyKey(apiKey);
    const client = new OpenAI({apiKey, baseURL: OPENAI_ADDRESS, organization: null, project: null, fetch});
    const ids: string[] = [];
    for await (const model of client.models.list()) {
        ids.push(model.id);
    }
    return ids.filter((id) => /^(gpt-|o\d)/.test(id)).sort();
}
