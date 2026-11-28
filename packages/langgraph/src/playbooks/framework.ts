import {tool} from "@langchain/core/tools";
import {Annotation, Command, END, interrupt, START, StateGraph} from "@langchain/langgraph";
import {z} from "zod/v4";
import type {CoordinatorHost} from "../coordinator/host.js";
import type {CoordinatorChatModel} from "../coordinator/turn.js";
import type {StoreCheckpointSaver} from "./checkpoint.js";

/** What a run is given: the app's host to act through, the coordinator's model to decide with, and where to report each step. */
export interface PlaybookRuntime {
    readonly host: CoordinatorHost;
    readonly model: CoordinatorChatModel;
    readonly onStep?: ((event: PlaybookStepEvent) => void) | undefined;
}

/** A step began or ended, for the run view. */
export interface PlaybookStepEvent {
    readonly step: string;
    readonly title: string;
    readonly status: "running" | "done" | "failed";
    readonly detail?: string | undefined;
}

/**
 * What a step sees: the run's input, what each step before it returned, and how often each step has run. A step
 * reads only steps declared before it, which have always run by then.
 */
export interface StepView<In, S> {
    readonly in: In;
    readonly state: S;
    readonly loops: Readonly<Record<string, number>>;
}

/** One kind of step: its title for the run view, what it does, and a few words about what it returned. */
export interface PlaybookNode<In, S, R> {
    readonly title: string;
    readonly run: (view: StepView<In, S>, runtime: PlaybookRuntime) => Promise<R>;
    readonly describe?: (result: R) => string;
}

/** One thing a run asks for, from its input's schema: its name, its label (the schema's description), its type. */
export interface PlaybookField {
    readonly name: string;
    readonly label: string;
    readonly type: "string" | "number";
    readonly optional: boolean;
}

/** A playbook's steps, in order, as the run view lists them before they run. */
export interface PlaybookStepInfo {
    readonly name: string;
    readonly title: string;
}

/** How a run stands after it was started or answered. */
export type PlaybookOutcome<Out> =
    | {readonly status: "done"; readonly output: Out}
    | {readonly status: "waiting"; readonly question: string; readonly options: readonly string[]};

export interface Playbook<In, Out> {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly input: z.ZodType<In>;
    readonly output: z.ZodType<Out>;
    readonly steps: readonly PlaybookStepInfo[];
    readonly fields: readonly PlaybookField[];
    /** Starts a run as the thread given, its checkpoints in `saver`. */
    start(options: {readonly runtime: PlaybookRuntime; readonly saver: StoreCheckpointSaver; readonly threadId: string; readonly input: unknown}): Promise<PlaybookOutcome<Out>>;
    /** Goes on with a run that waits for you, with your answer, from its checkpoints. */
    resume(options: {readonly runtime: PlaybookRuntime; readonly saver: StoreCheckpointSaver; readonly threadId: string; readonly answer: string}): Promise<PlaybookOutcome<Out>>;
}

interface Declared {
    readonly name: string;
    readonly node: PlaybookNode<any, any, any>;
}

/**
 * The typed builder (docs/phase-2-coordinator.md, part 4). Steps run in the order they are declared; `branch` sends a
 * decision's choice to a step or to the end; `loop` goes back to an earlier step as often as `times` says, then on.
 */
export class PlaybookBuilder<In, Out, S extends Record<string, unknown>> {
    readonly #meta: {id: string; title: string; description: string; input: z.ZodType<In>; output: z.ZodType<Out>};
    readonly #steps: Declared[];
    readonly #branches: Map<string, Record<string, string>>;
    readonly #loops: Map<string, {back: string; times: (view: StepView<In, S>) => number}>;

    constructor(meta: {id: string; title: string; description: string; input: z.ZodType<In>; output: z.ZodType<Out>}, steps: Declared[] = [], branches = new Map<string, Record<string, string>>(), loops = new Map<string, {back: string; times: (view: StepView<In, any>) => number}>()) {
        this.#meta = meta;
        this.#steps = steps;
        this.#branches = branches;
        this.#loops = loops;
    }

    step<Name extends string, R>(name: Name, node: PlaybookNode<In, S, R>): PlaybookBuilder<In, Out, S & {[K in Name]: R}> {
        if (this.#steps.some((one) => one.name === name)) {
            throw new Error(`The playbook "${this.#meta.id}" already has a step "${name}".`);
        }
        return new PlaybookBuilder(this.#meta, [...this.#steps, {name, node}], this.#branches, this.#loops as Map<string, any>);
    }

    /** After `from`, which must return `{choice}`, go to the step (or the end) its choice names. */
    branch(from: keyof S & string, routes: Record<string, string>): PlaybookBuilder<In, Out, S> {
        return new PlaybookBuilder(this.#meta, this.#steps, new Map([...this.#branches, [from, routes]]), this.#loops as Map<string, any>);
    }

    /** After `from`, go back to `back` until `from` has run `times` times; then on. */
    loop(from: keyof S & string, back: keyof S & string, options: {readonly times: (view: StepView<In, S>) => number}): PlaybookBuilder<In, Out, S> {
        return new PlaybookBuilder(this.#meta, this.#steps, this.#branches, new Map([...this.#loops, [from, {back, times: options.times}]]) as Map<string, any>);
    }

    /** The end: what the run returns, checked against the playbook's output. */
    end(name: string, finish: (view: StepView<In, S>) => Out, title = "Done"): Playbook<In, Out> {
        return compile(this.#meta, this.#steps, this.#branches, this.#loops, {name, title, finish: finish as (view: any) => Out});
    }
}

export function definePlaybook<In, Out>(meta: {readonly id: string; readonly title: string; readonly description: string; readonly input: z.ZodType<In>; readonly output: z.ZodType<Out>}): PlaybookBuilder<In, Out, {}> {
    return new PlaybookBuilder(meta);
}

const RunState = Annotation.Root({
    input: Annotation<unknown>(),
    results: Annotation<Record<string, unknown>>({reducer: (a, b) => ({...a, ...b}), default: () => ({})}),
    loops: Annotation<Record<string, number>>({reducer: (a, b) => ({...a, ...b}), default: () => ({})}),
    output: Annotation<unknown>(),
});
type RunStateType = typeof RunState.State;

function compile<In, Out>(
    meta: {id: string; title: string; description: string; input: z.ZodType<In>; output: z.ZodType<Out>},
    steps: readonly Declared[],
    branches: ReadonlyMap<string, Record<string, string>>,
    loops: ReadonlyMap<string, {back: string; times: (view: StepView<In, any>) => number}>,
    end: {name: string; title: string; finish: (view: any) => Out},
): Playbook<In, Out> {
    if (steps.length === 0) {
        throw new Error(`The playbook "${meta.id}" has no steps.`);
    }
    const known = new Set([...steps.map((one) => one.name), end.name]);
    for (const [from, routes] of branches) {
        for (const target of Object.values(routes)) {
            if (!known.has(target)) {
                throw new Error(`The playbook "${meta.id}" sends "${from}" to "${target}", which is not one of its steps.`);
            }
        }
    }
    const view = (state: RunStateType): StepView<In, any> => ({in: state.input as In, state: state.results, loops: state.loops});

    const build = (runtime: PlaybookRuntime) => {
        const graph = new StateGraph(RunState) as unknown as StateGraph<any, any, any, string>;
        steps.forEach(({name, node}) => {
            graph.addNode(name, async (state: RunStateType) => {
                runtime.onStep?.({step: name, title: node.title, status: "running"});
                try {
                    const result = await node.run(view(state), runtime);
                    runtime.onStep?.({step: name, title: node.title, status: "done", detail: node.describe?.(result)});
                    return {results: {[name]: result}, loops: {[name]: (state.loops[name] ?? 0) + 1}};
                } catch (error) {
                    // A pause for your answer is LangGraph's own signal, not a failure.
                    if (error instanceof Error && error.name === "GraphInterrupt") {
                        throw error;
                    }
                    runtime.onStep?.({step: name, title: node.title, status: "failed", detail: error instanceof Error ? error.message : String(error)});
                    throw error;
                }
            });
        });
        graph.addNode(end.name, async (state: RunStateType) => ({output: meta.output.parse(end.finish(view(state)))}));
        graph.addEdge(START, steps[0]!.name);
        steps.forEach(({name}, index) => {
            const next = steps[index + 1]?.name ?? end.name;
            const routes = branches.get(name);
            const loop = loops.get(name);
            if (routes !== undefined) {
                graph.addConditionalEdges(name, (state: RunStateType) => {
                    const choice = (state.results[name] as {choice?: string} | undefined)?.choice ?? "";
                    const target = routes[choice];
                    if (target === undefined) {
                        throw new Error(`The step "${name}" chose "${choice}", which leads nowhere.`);
                    }
                    return target;
                });
            } else if (loop !== undefined) {
                graph.addConditionalEdges(name, (state: RunStateType) => ((state.loops[name] ?? 0) < loop.times(view(state)) ? loop.back : next));
            } else {
                graph.addEdge(name, next);
            }
        });
        graph.addEdge(end.name, END);
        return graph;
    };

    const outcome = async (compiled: any, config: {configurable: {thread_id: string}}): Promise<PlaybookOutcome<Out>> => {
        const snapshot = await compiled.getState(config);
        const waiting = (snapshot.tasks as Array<{interrupts?: Array<{value?: unknown}>}>).flatMap((task) => task.interrupts ?? [])[0]?.value as {question?: string; options?: string[]} | undefined;
        if (waiting !== undefined) {
            return {status: "waiting", question: waiting.question ?? "", options: waiting.options ?? []};
        }
        return {status: "done", output: snapshot.values.output as Out};
    };

    return {
        id: meta.id,
        title: meta.title,
        description: meta.description,
        input: meta.input,
        output: meta.output,
        steps: [...steps.map(({name, node}) => ({name, title: node.title})), {name: end.name, title: end.title}],
        fields: fieldsOf(meta.input),
        async start({runtime, saver, threadId, input}) {
            const parsed = meta.input.parse(input);
            const compiled = build(runtime).compile({checkpointer: saver});
            const config = {configurable: {thread_id: threadId}, recursionLimit: 200};
            await compiled.invoke({input: parsed}, config);
            return outcome(compiled, config);
        },
        async resume({runtime, saver, threadId, answer}) {
            await saver.hydrate(threadId);
            const compiled = build(runtime).compile({checkpointer: saver});
            const config = {configurable: {thread_id: threadId}, recursionLimit: 200};
            await compiled.invoke(new Command({resume: answer}), config);
            return outcome(compiled, config);
        },
    };
}

/** What a run asks for, read from its input's JSON schema. A field with a default is optional. */
function fieldsOf(input: z.ZodType): PlaybookField[] {
    const schema = z.toJSONSchema(input, {io: "input"}) as {properties?: Record<string, {type?: string; description?: string}>; required?: string[]};
    return Object.entries(schema.properties ?? {}).map(([name, property]) => ({
        name,
        label: property.description ?? name,
        type: property.type === "number" || property.type === "integer" ? "number" : "string",
        optional: !(schema.required ?? []).includes(name),
    }));
}

// --- the steps playbooks are made of ---------------------------------------------------------------------------------

type Pick<In, S, T> = T | ((view: StepView<In, S>) => T);
const pick = <In, S, T>(value: Pick<In, S, T>, view: StepView<In, S>): T => (typeof value === "function" ? (value as (view: StepView<In, S>) => T)(view) : value);

/** What a chat turn returned: how it ended and the agent's last reply. */
export interface ChatTurnResult {
    readonly status: string;
    readonly reply: string;
}

/** Sends a message to a chat as you, waits for its turn to end, and returns the reply. */
export function chatTurn<In, S>(spec: {readonly title: string; readonly chat: Pick<In, S, string>; readonly prompt: Pick<In, S, string>; readonly timeoutSeconds?: number}): PlaybookNode<In, S, ChatTurnResult> {
    return {
        title: spec.title,
        run: async (view, {host}) => {
            const chatId = pick(spec.chat, view);
            await host.sendAsYou({chatId, text: pick(spec.prompt, view)});
            const end = await host.waitForTurn({chatId, timeoutSeconds: spec.timeoutSeconds});
            if (end.status === "failed" || end.status === "interrupted") {
                throw new Error(`The chat's turn ${end.status === "failed" ? "failed" : "was stopped"}.`);
            }
            return {status: end.status, reply: end.reply};
        },
        describe: (result) => (result.reply.length > 60 ? `${result.reply.slice(0, 59)}…` : result.reply),
    };
}

/** Starts a chat on an account, in a folder; returns it. */
export function startChat<In, S>(spec: {readonly title: string; readonly account: Pick<In, S, string>; readonly folder?: Pick<In, S, string | undefined>; readonly model?: string}): PlaybookNode<In, S, {readonly chatId: string}> {
    return {
        title: spec.title,
        run: async (view, {host}) => {
            const started = await host.startChat({accountId: pick(spec.account, view), folder: spec.folder === undefined ? undefined : pick(spec.folder, view), model: spec.model});
            return {chatId: started.chatId};
        },
    };
}

/** The coordinator's model chooses one option, from what `context` gives it; returns the choice and why. */
export function decide<In, S, K extends string>(question: string, options: Readonly<Record<K, string>>, spec: {readonly context: (view: StepView<In, S>) => string}): PlaybookNode<In, S, {readonly choice: K; readonly reason: string}> {
    const keys = Object.keys(options) as K[];
    const choose = tool(async () => "chosen", {
        name: "choose",
        description: "Gives your choice.",
        schema: z.object({choice: z.enum(keys as [K, ...K[]]), reason: z.string()}),
    });
    return {
        title: question,
        run: async (view, {model}) => {
            const asked = model.bindTools !== undefined ? model.bindTools([choose]) : model;
            const prompt = [
                `Decide: ${question}`,
                `Options: ${keys.map((key) => `${key} = ${options[key]}`).join("; ")}.`,
                "Call the choose tool with one option and a short reason.",
                "",
                spec.context(view),
            ].join("\n");
            const {HumanMessage, SystemMessage} = await import("@langchain/core/messages");
            const reply = (await asked.invoke([new SystemMessage("You decide one step of a playbook."), new HumanMessage(prompt)])) as {tool_calls?: Array<{args?: Record<string, unknown>}>; text?: string};
            const args = reply.tool_calls?.[0]?.args ?? {};
            const said = typeof args["choice"] === "string" ? args["choice"] : keys.find((key) => (reply.text ?? "").toLowerCase().includes(key.toLowerCase()));
            if (said === undefined || !keys.includes(said as K)) {
                throw new Error(`The model did not choose one of: ${keys.join(", ")}.`);
            }
            return {choice: said as K, reason: typeof args["reason"] === "string" ? args["reason"] : ""};
        },
        describe: (result) => `${result.choice}${result.reason === "" ? "" : `: ${result.reason}`}`,
    };
}

/** Pauses the run and asks you; it goes on with your answer, even after a restart. */
export function waitForYou<In, S>(spec: {readonly title: string; readonly question: Pick<In, S, string>; readonly options?: Pick<In, S, readonly string[]>}): PlaybookNode<In, S, {readonly answer: string}> {
    return {
        title: spec.title,
        run: async (view) => ({answer: String(interrupt({question: pick(spec.question, view), options: [...(spec.options === undefined ? [] : pick(spec.options, view))]}))}),
        describe: (result) => result.answer,
    };
}

// --- one task on several agents (Centra 2.9) -------------------------------------------------------------------------

/** One agent's part in a fan-out: its copy, its chat, and how it went. */
export interface FanOutAgent {
    readonly worktreeId: string;
    readonly label: string;
    readonly accountId: string;
    readonly chatId: string;
    readonly finished: boolean;
    readonly tests: {readonly passed: number; readonly total: number} | null;
    readonly files: number;
    readonly insertions: number;
    readonly deletions: number;
    readonly seconds: number;
    /** What the agent said it did, or why it did not finish. */
    readonly notes: string;
}

/** What each agent is asked once it has done the task, so its tests can be compared. */
export const TESTS_PROMPT = "Run the project's tests now, changing nothing. End your reply with one line exactly like this: Tests: 12 of 12 pass";

/** The answer that keeps no copy. */
export const KEEP_NONE = "Keep none";

/** "Tests: 12 of 14 pass", or "13 of 14 tests pass", in an agent's reply; null when it says neither. */
export function testsIn(reply: string): {readonly passed: number; readonly total: number} | null {
    const found = /tests?:\s*(\d+)\s*(?:of|\/)\s*(\d+)/i.exec(reply) ?? /(\d+)\s*(?:of|\/)\s*(\d+)\s+(?:tests?\s+)?pass/i.exec(reply);
    if (found === null) {
        return null;
    }
    const passed = Number(found[1]);
    const total = Number(found[2]);
    return total >= passed ? {passed, total} : null;
}

const firstParagraph = (text: string, length = 280): string => {
    const paragraph = (text.trim().split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ");
    return paragraph.length > length ? `${paragraph.slice(0, length - 1)}…` : paragraph;
};

/**
 * The same task on several accounts (your answer 3): a copy of the folder for each, made before any agent starts, so an
 * account the app refuses stops the run first; then each agent in its own chat in its copy, all at once: the task, then
 * its tests. What each did is recorded with its copy. An agent that does not finish is recorded as such; the others go on.
 */
export function fanOut<In, S>(spec: {
    readonly title: string;
    readonly folder: Pick<In, S, string>;
    readonly task: Pick<In, S, string>;
    readonly accounts: Pick<In, S, readonly string[]>;
    readonly testsPrompt?: string;
    readonly timeoutSeconds?: number;
}): PlaybookNode<In, S, {readonly agents: readonly FanOutAgent[]}> {
    return {
        title: spec.title,
        run: async (view, {host}) => {
            const {makeWorktree, recordResult} = host;
            if (makeWorktree === undefined || recordResult === undefined) {
                throw new Error("This app cannot copy a folder for several agents.");
            }
            const accounts = [...new Set(pick(spec.accounts, view))];
            if (accounts.length < 2) {
                throw new Error("Give at least two accounts.");
            }
            const folder = pick(spec.folder, view);
            const task = pick(spec.task, view);
            const copies: Array<{accountId: string; copy: Awaited<ReturnType<typeof makeWorktree>>}> = [];
            for (const accountId of accounts) {
                copies.push({accountId, copy: await makeWorktree.call(host, {accountId, folder, task})});
            }
            const agents = await Promise.all(
                copies.map(async ({accountId, copy}): Promise<FanOutAgent> => {
                    const started = Date.now();
                    const seconds = (): number => Math.round((Date.now() - started) / 1000);
                    let chatId = "";
                    try {
                        chatId = (await host.startChat({accountId, folder: copy.folder})).chatId;
                        await host.sendAsYou({chatId, text: task});
                        const done = await host.waitForTurn({chatId, timeoutSeconds: spec.timeoutSeconds});
                        if (done.status !== "completed") {
                            throw new Error(done.status === "timedOut" ? "Its turn ran out of time." : done.status === "failed" ? "Its turn failed." : "Its turn was stopped.");
                        }
                        await host.sendAsYou({chatId, text: spec.testsPrompt ?? TESTS_PROMPT});
                        const tested = await host.waitForTurn({chatId, timeoutSeconds: spec.timeoutSeconds});
                        const tests = testsIn(tested.reply);
                        const notes = firstParagraph(done.reply);
                        const change = await recordResult.call(host, {worktreeId: copy.worktreeId, chatId, tests, notes, seconds: seconds()});
                        return {worktreeId: copy.worktreeId, label: copy.label, accountId, chatId, finished: true, tests, ...change, seconds: seconds(), notes};
                    } catch (error) {
                        const notes = error instanceof Error ? error.message : String(error);
                        const change = await recordResult
                            .call(host, {worktreeId: copy.worktreeId, ...(chatId === "" ? {} : {chatId}), failed: true, notes, seconds: seconds()})
                            .catch(() => ({files: 0, insertions: 0, deletions: 0}));
                        return {worktreeId: copy.worktreeId, label: copy.label, accountId, chatId, finished: false, tests: null, ...change, seconds: seconds(), notes};
                    }
                }),
            );
            return {agents};
        },
        describe: (result) => `${result.agents.filter((agent) => agent.finished).length} of ${result.agents.length} finished`,
    };
}

/** How the comparison reads one agent's result. */
export function describeAgent(agent: FanOutAgent): string {
    const tests = agent.tests === null ? "Tests: not reported" : `Tests: ${agent.tests.passed} of ${agent.tests.total} pass`;
    return `${agent.worktreeId}: ${agent.label}. ${tests}. Change: ${agent.files} files, +${agent.insertions} -${agent.deletions}. Time: ${Math.max(1, Math.round(agent.seconds / 60))} min. Notes: ${agent.notes}`;
}

/** The coordinator's model picks the result it would keep, and says why; the app is told, for the comparison. */
export function compareResults<In, S>(spec: {readonly title: string; readonly agents: (view: StepView<In, S>) => readonly FanOutAgent[]}): PlaybookNode<In, S, {readonly choice: string; readonly label: string; readonly reason: string}> {
    return {
        title: spec.title,
        run: async (view, runtime) => {
            const finished = spec.agents(view).filter((agent) => agent.finished);
            const first = finished[0];
            if (first === undefined) {
                throw new Error("No agent finished, so there is nothing to compare.");
            }
            let choice = first.worktreeId;
            let reason = "the only one that finished";
            if (finished.length > 1) {
                const options = Object.fromEntries(finished.map((agent) => [agent.worktreeId, agent.label])) as Record<string, string>;
                const decided = await decide<In, S, string>("Which result is best to keep?", options, {
                    context: () =>
                        [
                            "Prefer every test passing, then the smallest change that does the task, then the shortest time. A new dependency, or rewriting what the task did not ask for, counts against.",
                            ...finished.map(describeAgent),
                        ].join("\n"),
                }).run(view, runtime);
                choice = decided.choice;
                reason = decided.reason;
            }
            await runtime.host.recommend?.({worktreeId: choice, reason});
            return {choice, label: finished.find((agent) => agent.worktreeId === choice)?.label ?? choice, reason};
        },
        describe: (result) => `${result.label}${result.reason === "" ? "" : `: ${result.reason}`}`,
    };
}

/** Brings in the copy you chose, by your answer, and removes the others; with "Keep none", removes them all. */
export function keepCopy<In, S>(spec: {readonly title: string; readonly choice: Pick<In, S, string>}): PlaybookNode<In, S, {readonly kept: string | null}> {
    return {
        title: spec.title,
        run: async (view, {host}) => {
            if (host.keepWorktree === undefined) {
                throw new Error("This app cannot keep a copy.");
            }
            return host.keepWorktree({choice: pick(spec.choice, view)});
        },
        describe: (result) => (result.kept === null ? "None kept; every copy removed" : `Kept ${result.kept}; the other copies removed`),
    };
}
