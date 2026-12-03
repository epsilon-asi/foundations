import Anthropic from "@anthropic-ai/sdk";
import type {BaseCallbackHandler} from "@langchain/core/callbacks/base";
import {ChatAnthropic} from "@langchain/anthropic";
import {ChatOpenAI} from "@langchain/openai";
import OpenAI from "openai";

/** Who answers as the coordinator: OpenAI's models, or Anthropic's Claude models through the Claude API. */
export const COORDINATOR_PROVIDERS = ["openai", "anthropic"] as const;
export type CoordinatorProvider = (typeof COORDINATOR_PROVIDERS)[number];

/**
 * Where the coordinator's model is reached. Set in code, never taken from the environment, so a variable such as
 * OPENAI_BASE_URL in the shell that started the app cannot send the key or the chats' text anywhere else.
 */
export const OPENAI_ADDRESS = "https://api.openai.com/v1";

/** The same for the Claude API: ANTHROPIC_BASE_URL, ANTHROPIC_API_URL or LANGSMITH_GATEWAY cannot move it. */
export const ANTHROPIC_ADDRESS = "https://api.anthropic.com";

/** Each provider's model for the coordinator, unless another is chosen in its settings. */
export const DEFAULT_COORDINATOR_MODELS: Readonly<Record<CoordinatorProvider, string>> = {
    openai: "gpt-6.2-sol",
    anthropic: "claude-opus-5-5",
};

/** OpenAI's model for the coordinator unless another is chosen in its settings. */
export const DEFAULT_COORDINATOR_MODEL = DEFAULT_COORDINATOR_MODELS.openai;

/**
 * The most one Claude reply may use, its thinking included. Claude's newest models always think, and a model-sized
 * default would be past what the SDK allows a reply that is not streamed.
 */
export const CLAUDE_MAX_TOKENS = 16_000;

export interface CoordinatorModelOptions {
    /** Whose model. OpenAI's when not named, as before there was a choice. */
    readonly provider?: CoordinatorProvider | undefined;
    /** Handed over explicitly: neither client reads OPENAI_API_KEY or ANTHROPIC_API_KEY. */
    readonly apiKey: string;
    readonly model?: string | undefined;
    /** For tests: how requests are sent. */
    readonly fetch?: typeof globalThis.fetch | undefined;
    /** Told of every call, as a RunRecorder is to count a run's tokens. */
    readonly callbacks?: readonly BaseCallbackHandler[] | undefined;
}

const KEY_NAMES: Readonly<Record<CoordinatorProvider, string>> = {openai: "an OpenAI API key", anthropic: "a Claude API key"};

const refuseEmptyKey = (provider: CoordinatorProvider, apiKey: string): void => {
    if (apiKey.trim() === "") {
        throw new Error(`The coordinator needs ${KEY_NAMES[provider]}.`);
    }
};

/**
 * The Claude API client's credential and address. The key handed over is its only credential: given one in code,
 * Anthropic's SDK reads no token from ANTHROPIC_AUTH_TOKEN, no profile signed in with `ant`, and no workload identity.
 * `authToken: null` says so again for an older SDK, which read ANTHROPIC_AUTH_TOKEN beside a key it was given.
 */
const claudeClientOptions = (fetch: typeof globalThis.fetch | undefined) => ({authToken: null, ...(fetch === undefined ? {} : {fetch})});

/**
 * The coordinator's model, on its provider's own address with the key it is given, and nothing from the environment.
 * Its provider's defaults stand otherwise: on Claude, adaptive thinking at the model's own effort.
 */
export function createCoordinatorModel({provider = "openai", apiKey, model, fetch, callbacks}: CoordinatorModelOptions): ChatOpenAI | ChatAnthropic {
    refuseEmptyKey(provider, apiKey);
    if (provider === "anthropic") {
        return new ChatAnthropic({
            apiKey,
            anthropicApiUrl: ANTHROPIC_ADDRESS,
            model: model ?? DEFAULT_COORDINATOR_MODELS.anthropic,
            maxTokens: CLAUDE_MAX_TOKENS,
            callbacks: [...(callbacks ?? [])],
            clientOptions: claudeClientOptions(fetch),
        });
    }
    return new ChatOpenAI({
        apiKey,
        model: model ?? DEFAULT_COORDINATOR_MODELS.openai,
        useResponsesApi: true,
        callbacks: [...(callbacks ?? [])],
        configuration: {baseURL: OPENAI_ADDRESS, organization: null, project: null, fetch},
    });
}

/** The chat models the key can use, by id, for the coordinator's settings. */
export async function listCoordinatorModels({provider = "openai", apiKey, fetch}: Omit<CoordinatorModelOptions, "model" | "callbacks">): Promise<string[]> {
    refuseEmptyKey(provider, apiKey);
    const ids: string[] = [];
    if (provider === "anthropic") {
        const client = new Anthropic({apiKey, baseURL: ANTHROPIC_ADDRESS, ...claudeClientOptions(fetch)});
        for await (const model of client.models.list()) {
            ids.push(model.id);
        }
        return ids.filter((id) => id.startsWith("claude-")).sort();
    }
    const client = new OpenAI({apiKey, baseURL: OPENAI_ADDRESS, organization: null, project: null, fetch});
    for await (const model of client.models.list()) {
        ids.push(model.id);
    }
    return ids.filter((id) => /^(gpt-|o\d)/.test(id)).sort();
}
