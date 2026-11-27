import {BaseChatModel, type BaseChatModelParams} from "@langchain/core/language_models/chat_models";
import {AIMessage, type BaseMessage} from "@langchain/core/messages";
import type {ChatResult} from "@langchain/core/outputs";

/** One reply of a scripted model: words, tool calls, or both, with the tokens it pretends to have used. */
export interface ScriptedReply {
    readonly text?: string;
    readonly toolCalls?: readonly {readonly name: string; readonly args: Record<string, unknown>}[];
    readonly usage?: {readonly input: number; readonly output: number};
}

/** A reply as given, or worked out from the messages so far. */
export type ScriptStep = ScriptedReply | ((messages: readonly BaseMessage[]) => ScriptedReply);

/**
 * A chat model that answers from a script: no network, no key. Each call takes the next step of the script, or
 * asks the one function given for every call. Its tools are known by name only: it calls whatever the script says.
 * For tests, and for the app's fake mode.
 */
export class ScriptedChatModel extends BaseChatModel {
    /** The messages each call was given, in order. */
    readonly calls: BaseMessage[][] = [];
    readonly #script: readonly ScriptStep[] | ((messages: readonly BaseMessage[]) => ScriptedReply);
    #next = 0;

    constructor(script: readonly ScriptStep[] | ((messages: readonly BaseMessage[]) => ScriptedReply), params: BaseChatModelParams = {}) {
        super(params);
        this.#script = script;
    }

    _llmType(): string {
        return "scripted";
    }

    override bindTools(): this {
        return this;
    }

    async _generate(messages: BaseMessage[]): Promise<ChatResult> {
        this.calls.push([...messages]);
        const step = typeof this.#script === "function" ? this.#script : this.#script[this.#next++];
        if (step === undefined) {
            throw new Error("The scripted model has no reply left.");
        }
        const reply = typeof step === "function" ? step(messages) : step;
        const usage = reply.usage ?? {input: 0, output: 0};
        const message = new AIMessage({
            content: reply.text ?? "",
            tool_calls: (reply.toolCalls ?? []).map((call, index) => ({id: `call_${this.calls.length}_${index}`, name: call.name, args: call.args, type: "tool_call" as const})),
            usage_metadata: {input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output},
        });
        return {generations: [{text: reply.text ?? "", message}]};
    }
}
