import {AIMessage, HumanMessage, SystemMessage, type BaseMessage} from "@langchain/core/messages";
import type {StructuredToolInterface} from "@langchain/core/tools";
import {END, GraphRecursionError, MessagesAnnotation, START, StateGraph} from "@langchain/langgraph";
import {ToolNode} from "@langchain/langgraph/prebuilt";
import {RunRecorder} from "../common/callbacks/RunRecorder.js";

/** The part of a chat model a turn uses; every LangChain chat model has it. Typed by shape, as option selection's is. */
export interface CoordinatorChatModel {
    invoke(input: BaseMessage[], options?: any): Promise<BaseMessage>;
    bindTools?(tools: any[], kwargs?: any): {invoke(input: BaseMessage[], options?: any): Promise<BaseMessage>};
}

/** One message of the coordinator's own chat with you. */
export interface CoordinatorHistoryEntry {
    readonly from: "you" | "coordinator";
    readonly text: string;
}

export interface CoordinatorTurnOptions {
    readonly model: CoordinatorChatModel;
    /** Who it is and what it may do: its system prompt. */
    readonly instructions: string;
    /** The chat with you so far, your newest message last. */
    readonly history: readonly CoordinatorHistoryEntry[];
    readonly tools?: readonly StructuredToolInterface[];
    /** Model calls a turn may make before it stops. Default 12. */
    readonly maxSteps?: number;
    readonly recorder?: RunRecorder;
    readonly signal?: AbortSignal;
}

export interface CoordinatorToolStep {
    readonly name: string;
    readonly input: unknown;
    readonly output: string | undefined;
    /** True when the app refused the call or it failed. */
    readonly failed: boolean;
}

export interface CoordinatorTurnResult {
    readonly reply: string;
    readonly steps: readonly CoordinatorToolStep[];
    readonly usage: {readonly inputTokens: number; readonly outputTokens: number; readonly modelCalls: number};
}

const DEFAULT_MAX_STEPS = 12;

/**
 * One turn of the coordinator: its model answers your newest message, calling its tools as often as it needs, until
 * it replies with words alone or reaches its limit of steps. A refused tool call reaches the model as an error.
 */
export async function runCoordinatorTurn(options: CoordinatorTurnOptions): Promise<CoordinatorTurnResult> {
    const tools = [...(options.tools ?? [])];
    const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    const model = tools.length > 0 && options.model.bindTools !== undefined ? options.model.bindTools(tools) : options.model;
    const graph = new StateGraph(MessagesAnnotation)
        .addNode("agent", async (state, config) => ({messages: [await model.invoke([new SystemMessage(options.instructions), ...state.messages], config)]}))
        .addNode("tools", new ToolNode(tools, {handleToolErrors: true}))
        .addEdge(START, "agent")
        .addConditionalEdges("agent", (state) => ((state.messages.at(-1) as AIMessage | undefined)?.tool_calls?.length ? "tools" : END), ["tools", END])
        .addEdge("tools", "agent")
        .compile();
    const recorder = options.recorder ?? new RunRecorder();
    const history = options.history.map((entry) => (entry.from === "you" ? new HumanMessage(entry.text) : new AIMessage(entry.text)));
    let messages: BaseMessage[];
    try {
        const result = await graph.invoke({messages: history}, {callbacks: [recorder], recursionLimit: maxSteps * 2, ...(options.signal === undefined ? {} : {signal: options.signal})});
        messages = result.messages;
    } catch (error) {
        if (error instanceof GraphRecursionError) {
            throw new Error(`The coordinator stopped after ${maxSteps} steps without an answer.`);
        }
        throw error;
    }
    const summary = recorder.summary();
    return {
        reply: messages.at(-1)?.text ?? "",
        steps: recorder.toolCalls.map((call) => ({
            name: call.name,
            input: call.input,
            output: call.output,
            failed: call.error !== undefined || (call.output?.startsWith("Error") ?? false),
        })),
        usage: {inputTokens: summary.inputTokens, outputTokens: summary.outputTokens, modelCalls: summary.modelCalls},
    };
}
