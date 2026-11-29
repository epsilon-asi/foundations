import {describe, expect, it} from "vitest";
import {z} from "zod/v4";
import {
    chatTurn,
    type CheckpointStore,
    coordinatorTools,
    type CoordinatorHost,
    decide,
    definePlaybook,
    fixTests,
    PLAYBOOKS,
    type PlaybookStepEvent,
    KEEP_NONE,
    reviewChanges,
    ScriptedChatModel,
    severalAgents,
    testsIn,
    StoreCheckpointSaver,
    waitForYou,
} from "../../src/index.js";

/** A host whose chats answer from `replies`, one per turn, recording what was asked. */
function host(replies: string[] = []) {
    const asked: string[] = [];
    const value: CoordinatorHost = {
        listAccounts: async () => [],
        listChats: async () => [],
        readChat: async ({chatId}) => ({chat: {chatId, accountId: "a", title: "t", folder: undefined, status: "idle"}, messages: []}),
        filesChanged: async ({chatId}) => ({chat: {chatId, accountId: "a", title: "t", folder: undefined, status: "idle"}, files: []}),
        startChat: async ({accountId, folder}) => {
            asked.push(`start ${accountId} ${folder ?? ""}`);
            return {chatId: "chat-9", accountId, title: "New chat", folder, status: "idle"};
        },
        sendAsYou: async ({chatId, text}) => void asked.push(`send ${chatId} ${text.split("\n")[0]}`),
        waitForTurn: async () => ({status: "completed", reply: replies.shift() ?? "nothing"}),
        stopTurn: async () => ({stopped: false}),
        askYou: async () => ({answer: "?"}),
    };
    return {host: value, asked};
}

/** Decides as a careful model would: "yes" when the report says everything passed. */
const judge = new ScriptedChatModel((messages) => {
    const asked = messages.at(-1)?.text ?? "";
    const passed = /all \d+ pass|everything passed/i.test(asked);
    return {toolCalls: [{name: "choose", args: {choice: passed ? "yes" : "no", reason: passed ? "they pass" : "something fails"}}], usage: {input: 10, output: 2}};
});

const memoryStore = (): CheckpointStore & {saved: Map<string, string>} => {
    const saved = new Map<string, string>();
    return {saved, load: async (id) => saved.get(id), save: async (id, data) => void saved.set(id, data)};
};

describe("playbooks", () => {
    it("fixes the tests until they pass, round by round, and says how many rounds it took", async () => {
        const {host: chats, asked} = host(["2 failed: login, logout", "fixed the session file", "all 12 pass"]);
        const steps: PlaybookStepEvent[] = [];
        const outcome = await fixTests.start({runtime: {host: chats, model: judge, onStep: (event) => steps.push(event)}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-1", input: {chat: "chat-1"}});
        expect(outcome).toEqual({status: "done", output: {passed: true, rounds: 2}});
        expect(asked).toEqual(["send chat-1 Run the project's tests and report what fails, if anything.", "send chat-1 Fix what failed:", "send chat-1 Run the project's tests and report what fails, if anything."]);
        expect(steps.filter((step) => step.status === "done").map((step) => step.title)).toEqual(["Run the tests", "Did every test pass?", "Fix what failed", "Run the tests", "Did every test pass?"]);
        expect(steps.find((step) => step.title === "Did every test pass?" && step.status === "done")?.detail).toBe("no: something fails");
        expect(fixTests.steps.map((step) => step.title)).toEqual(["Run the tests", "Did every test pass?", "Fix what failed", "Done, or fix again"]);
        expect(fixTests.fields).toEqual([
            {name: "chat", label: "The chat whose folder holds the tests", type: "string", optional: false},
            {name: "maxRounds", label: "Rounds", type: "number", optional: true},
        ]);
    });

    it("stops after its rounds, and says the tests still fail", async () => {
        const {host: chats} = host(["1 failed", "tried", "1 failed", "tried again"]);
        const outcome = await fixTests.start({runtime: {host: chats, model: judge}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-2", input: {chat: "chat-1", maxRounds: 2}});
        expect(outcome).toEqual({status: "done", output: {passed: false, rounds: 2}});
    });

    it("reviews the changes in a folder, in a chat it starts there", async () => {
        const {host: chats, asked} = host(["Risks: none. Tests: add one for the parser."]);
        const outcome = await reviewChanges.start({runtime: {host: chats, model: judge}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-3", input: {account: "claude-work", folder: "/code/app"}});
        expect(outcome).toEqual({status: "done", output: {review: "Risks: none. Tests: add one for the parser.", chat: "chat-9"}});
        expect(asked[0]).toBe("start claude-work /code/app");
        expect(PLAYBOOKS.map((playbook) => playbook.id)).toEqual(["fix-tests", "review-changes", "several-agents"]);
    });

    it("waits for your answer, and goes on with it from its checkpoints after a restart, without doing again what it did", async () => {
        const store = memoryStore();
        const asking = definePlaybook({id: "ask", title: "Ask", description: "Asks, then acts.", input: z.object({chat: z.string()}), output: z.object({said: z.string()})})
            .step("look", chatTurn({title: "Look", chat: (s) => s.in.chat, prompt: () => "Look around."}))
            .step("ask", waitForYou({title: "Ask you", question: (s) => `It says "${s.state.look.reply}". Go on?`, options: ["Yes", "No"]}))
            .step("act", chatTurn({title: "Act", chat: (s) => s.in.chat, prompt: (s) => `You said ${s.state.ask.answer}.`}))
            .end("done", (s) => ({said: s.state.act.reply}));
        const first = host(["all quiet"]);
        expect(await asking.start({runtime: {host: first.host, model: judge}, saver: new StoreCheckpointSaver(store), threadId: "run-4", input: {chat: "c"}})).toEqual({status: "waiting", question: 'It says "all quiet". Go on?', options: ["Yes", "No"]});
        expect(store.saved.has("run-4")).toBe(true);

        // A new process: a fresh saver reads the run back.
        const second = host(["done it"]);
        expect(await asking.resume({runtime: {host: second.host, model: judge}, saver: new StoreCheckpointSaver(store), threadId: "run-4", answer: "Yes"})).toEqual({status: "done", output: {said: "done it"}});
        expect(second.asked).toEqual(["send c You said Yes."]);
    });

    it("refuses a playbook that is not whole", () => {
        const base = () => definePlaybook({id: "x", title: "X", description: "", input: z.object({}), output: z.object({})});
        expect(() => base().end("done", () => ({}))).toThrow('The playbook "x" has no steps.');
        const step = chatTurn<{}, {}>({title: "T", chat: "c", prompt: "p"});
        expect(() => base().step("a", step).step("a", step)).toThrow('The playbook "x" already has a step "a".');
        expect(() => base().step("a", decide("Q?", {yes: "y"}, {context: () => ""})).branch("a", {yes: "nowhere"}).end("done", () => ({}))).toThrow('sends "a" to "nowhere"');
    });

    it("fails a step when the model chooses nothing it was offered, and a chat turn that failed", async () => {
        const vague = new ScriptedChatModel([{text: "maybe"}]);
        const playbook = definePlaybook({id: "d", title: "D", description: "", input: z.object({}), output: z.object({c: z.string()})})
            .step("pick", decide("Pick?", {left: "Left", right: "Right"}, {context: () => "either"}))
            .end("done", (s) => ({c: s.state.pick.choice}));
        await expect(playbook.start({runtime: {host: host().host, model: vague}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-5", input: {}})).rejects.toThrow("The model did not choose one of: left, right.");

        const failing = {...host().host, waitForTurn: async () => ({status: "failed" as const, reply: ""})};
        await expect(fixTests.start({runtime: {host: failing, model: judge}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-6", input: {chat: "c"}})).rejects.toThrow("The chat's turn failed.");
    });

    it("reads a choice from the model's words when it gives no tool call, and refuses one that leads nowhere", async () => {
        const plain = {invoke: async () => ({text: "I would say right."})};
        const playbook = definePlaybook({id: "w", title: "W", description: "", input: z.object({}), output: z.object({c: z.string()})})
            .step("pick", decide("Pick?", {left: "Left", right: "Right"}, {context: () => "either"}))
            .end("done", (s) => ({c: `${s.state.pick.choice}/${s.state.pick.reason}`}));
        expect(await playbook.start({runtime: {host: host().host, model: plain as never}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-7", input: {}})).toEqual({status: "done", output: {c: "right/"}});

        const astray = definePlaybook({id: "a", title: "A", description: "", input: z.object({}), output: z.object({})})
            .step("pick", decide("Pick?", {left: "Left", right: "Right"}, {context: () => ""}))
            .branch("pick", {left: "done"})
            .end("done", () => ({}));
        const always = new ScriptedChatModel(() => ({toolCalls: [{name: "choose", args: {choice: "right", reason: "why not"}}]}));
        await expect(astray.start({runtime: {host: host().host, model: always}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-8", input: {}})).rejects.toThrow('The step "pick" chose "right", which leads nowhere.');
    });

    it("keeps each run's checkpoints apart in one saver, and a run with none saved starts afresh", async () => {
        const store = memoryStore();
        const saver = new StoreCheckpointSaver(store);
        await saver.hydrate("never-saved");
        await fixTests.start({runtime: {host: host(["all 3 pass"]).host, model: judge}, saver, threadId: "run-a", input: {chat: "a"}});
        await fixTests.start({runtime: {host: host(["all 4 pass"]).host, model: judge}, saver, threadId: "run-b", input: {chat: "b"}});
        expect(JSON.parse(store.saved.get("run-a") ?? "{}").writes).not.toEqual({});
        for (const key of Object.keys(JSON.parse(store.saved.get("run-a") ?? "{}").writes)) expect(JSON.parse(key)[0]).toBe("run-a");
    });

    it("is offered to the coordinator as a tool where its host can run playbooks", () => {
        const plain = host().host;
        expect(coordinatorTools(plain).map((one) => one.name)).not.toContain("run_playbook");
        const tools = coordinatorTools({...plain, runPlaybook: async () => ({status: "done"})});
        const runner = tools.find((one) => one.name === "run_playbook");
        expect(runner?.description).toContain("fix-tests (Fix the tests until they pass)");
        expect(runner?.description).toContain("review-changes");
    });

    it("answers in JSON, null when the host returns nothing", async () => {
        const tools = coordinatorTools({...host().host, runPlaybook: async () => undefined});
        expect(await tools.find((one) => one.name === "run_playbook")?.invoke({id: "fix-tests", input: {chat: "c"}})).toBe("null");
    });

    it("asks with no choices when it is given none", async () => {
        const open = definePlaybook({id: "o", title: "O", description: "", input: z.object({}), output: z.object({a: z.string()})})
            .step("ask", waitForYou({title: "Ask", question: "What next?"}))
            .end("done", (s) => ({a: s.state.ask.answer}));
        expect(await open.start({runtime: {host: host().host, model: judge}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-9", input: {}})).toEqual({status: "waiting", question: "What next?", options: []});
    });

    it("says what each step did, shortening a long reply, and why a stopped turn failed its step", async () => {
        const long = "The session file is now made for each test, and every test removes its own when it ends.";
        const steps: PlaybookStepEvent[] = [];
        const look = definePlaybook({id: "l", title: "L", description: "", input: z.object({}), output: z.object({r: z.string()})})
            .step("look", chatTurn({title: "Look", chat: "c", prompt: "Look."}))
            .end("done", (s) => ({r: s.state.look.reply}));
        await look.start({runtime: {host: host([long]).host, model: judge, onStep: (event) => steps.push(event)}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-j", input: {}});
        expect(steps.at(-1)).toEqual({step: "look", title: "Look", status: "done", detail: `${long.slice(0, 59)}…`});

        const failed: PlaybookStepEvent[] = [];
        const stopped = {...host().host, waitForTurn: async () => ({status: "interrupted" as const, reply: ""})};
        await expect(look.start({runtime: {host: stopped, model: judge, onStep: (event) => failed.push(event)}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-k", input: {}})).rejects.toThrow("The chat's turn was stopped.");
        expect(failed.at(-1)).toEqual({step: "look", title: "Look", status: "failed", detail: "The chat's turn was stopped."});
    });

    it("says a choice without a reason as the choice alone", async () => {
        const plain = {invoke: async () => ({text: "Right, I think."})};
        const steps: PlaybookStepEvent[] = [];
        const playbook = definePlaybook({id: "r", title: "R", description: "", input: z.object({}), output: z.object({c: z.string()})})
            .step("pick", decide("Pick?", {left: "Left", right: "Right"}, {context: () => "either"}))
            .end("done", (s) => ({c: s.state.pick.choice}));
        await playbook.start({runtime: {host: host().host, model: plain as never, onStep: (event) => steps.push(event)}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-l", input: {}});
        expect(steps.at(-1)).toMatchObject({step: "pick", status: "done", detail: "right"});
    });

    describe("the same task on several agents", () => {
        /** A host that copies folders: each account's agent answers from its own replies, and you answer the run. */
        function copying(replies: Record<string, string[]>, refused: string[] = []) {
            const base = host();
            const kept: string[] = [];
            const recommended: string[] = [];
            const chatsOf = new Map<string, string>();
            const value: CoordinatorHost = {
                ...base.host,
                startChat: async ({accountId, folder}) => {
                    const chatId = `chat-${accountId}`;
                    chatsOf.set(chatId, accountId);
                    base.asked.push(`start ${accountId} ${folder ?? ""}`);
                    return {chatId, accountId, title: "New chat", folder, status: "idle"};
                },
                waitForTurn: async ({chatId}) => {
                    const next = replies[chatsOf.get(chatId) ?? ""]?.shift();
                    return next === undefined ? {status: "failed", reply: ""} : {status: "completed", reply: next};
                },
                makeWorktree: async ({accountId, folder}) => {
                    if (refused.includes(accountId)) throw new Error(`This folder's rule leaves "${accountId}" out.`);
                    base.asked.push(`copy ${accountId} ${folder}`);
                    return {worktreeId: `wt-${accountId}`, folder: `/work/${accountId}/worktrees/copy`, label: `${accountId} · model`};
                },
                recordResult: async ({worktreeId, failed}) => (failed === true ? {files: 0, insertions: 0, deletions: 0} : worktreeId === "wt-a" ? {files: 2, insertions: 18, deletions: 4} : {files: 4, insertions: 63, deletions: 9}),
                recommend: async ({worktreeId, reason}) => void recommended.push(`${worktreeId}: ${reason}`),
                keepWorktree: async ({choice}) => {
                    kept.push(choice);
                    return {kept: choice === KEEP_NONE ? null : choice.replace(/^Keep /, "")};
                },
            };
            return {host: value, asked: base.asked, kept, recommended};
        }
        const compareModel = new ScriptedChatModel((messages) => {
            const asked = messages.at(-1)?.text ?? "";
            const best = /^(wt-\w+): .*?Tests: (\d+) of \2 pass/m.exec(asked)?.[1] ?? "wt-a";
            return {toolCalls: [{name: "choose", args: {choice: best, reason: "every test passes"}}], usage: {input: 10, output: 2}};
        });

        it("reads how many tests passed from an agent's reply", () => {
            expect(testsIn("All good.\nTests: 14 of 14 pass")).toEqual({passed: 14, total: 14});
            expect(testsIn("13 of 14 tests pass; one is flaky")).toEqual({passed: 13, total: 14});
            expect(testsIn("I could not run them.")).toBeNull();
            // More passing than there are is not a count to trust.
            expect(testsIn("Tests: 5 of 3 pass")).toBeNull();
        });

        it("copies the folder for each account first, runs every agent in its own copy, compares, and keeps the one you choose", async () => {
            const run = copying({a: ["Made the session file per test.", "Tests: 14 of 14 pass"], b: ["Added a library for temporary folders.", "Tests: 13 of 14 pass"]});
            const store = memoryStore();
            const waiting = await severalAgents.start({runtime: {host: run.host, model: compareModel}, saver: new StoreCheckpointSaver(store), threadId: "run-f", input: {folder: "/code/app", task: "Give each test its own session file", accounts: "a, b"}});
            expect(waiting).toEqual({
                status: "waiting",
                question: "Which copy do you keep? a · model is recommended: every test passes. Keeping one brings its changes into /code/app and removes the other copies.",
                options: ["Keep a · model", "Keep b · model", KEEP_NONE],
            });
            // Every copy before any agent started.
            expect(run.asked.slice(0, 2)).toEqual(["copy a /code/app", "copy b /code/app"]);
            expect(run.asked).toContain("start a /work/a/worktrees/copy");
            expect(run.recommended).toEqual(["wt-a: every test passes"]);
            const done = await severalAgents.resume({runtime: {host: run.host, model: compareModel}, saver: new StoreCheckpointSaver(store), threadId: "run-f", answer: "Keep a · model"});
            expect(done).toEqual({status: "done", output: {kept: "a · model", recommended: "a · model", agents: 2}});
            expect(run.kept).toEqual(["Keep a · model"]);
        });

        it("stops before any agent starts when an account is refused its copy, and goes on without an agent that does not finish", async () => {
            const refused = copying({a: ["done", "Tests: 1 of 1 pass"], b: ["done", "Tests: 1 of 1 pass"]}, ["b"]);
            await expect(severalAgents.start({runtime: {host: refused.host, model: compareModel}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-g", input: {folder: "/code/app", task: "t", accounts: "a,b"}})).rejects.toThrow(/leaves "b" out/);
            expect(refused.asked.some((line) => line.startsWith("start"))).toBe(false);

            const halfway = copying({a: ["Did it.", "Tests: 3 of 3 pass"], b: []});
            const waiting = await severalAgents.start({runtime: {host: halfway.host, model: compareModel}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-h", input: {folder: "/code/app", task: "t", accounts: "a,b"}});
            expect(waiting).toMatchObject({status: "waiting", options: ["Keep a · model", KEEP_NONE]});
            expect(halfway.recommended).toEqual(["wt-a: the only one that finished"]);
        });

        it("needs at least two accounts", async () => {
            const run = copying({});
            await expect(severalAgents.start({runtime: {host: run.host, model: compareModel}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-i", input: {folder: "/code/app", task: "t", accounts: "a"}})).rejects.toThrow(/at least two accounts/);
        });

        it("says so when the app cannot copy a folder, or cannot keep a copy", async () => {
            await expect(severalAgents.start({runtime: {host: host().host, model: compareModel}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-m", input: {folder: "/code/app", task: "t", accounts: "a,b"}})).rejects.toThrow("This app cannot copy a folder for several agents.");

            const run = copying({a: ["Did it.", "Tests: 2 of 2 pass"], b: ["Did it too.", "Tests: 1 of 2 pass"]});
            const noKeep: CoordinatorHost = {...run.host};
            delete (noKeep as {keepWorktree?: unknown}).keepWorktree;
            const store = memoryStore();
            await severalAgents.start({runtime: {host: noKeep, model: compareModel}, saver: new StoreCheckpointSaver(store), threadId: "run-n", input: {folder: "/code/app", task: "t", accounts: "a,b"}});
            await expect(severalAgents.resume({runtime: {host: noKeep, model: compareModel}, saver: new StoreCheckpointSaver(store), threadId: "run-n", answer: "Keep a · model"})).rejects.toThrow("This app cannot keep a copy.");
        });

        it("records why each agent did not finish, and stops when none did", async () => {
            const run = copying({});
            const notes: string[] = [];
            const turns: Record<string, "timedOut" | "interrupted"> = {"chat-a": "timedOut", "chat-b": "interrupted"};
            const failing: CoordinatorHost = {
                ...run.host,
                startChat: async (input) => (input.accountId === "c" ? Promise.reject("no room for another chat") : run.host.startChat(input)),
                waitForTurn: async ({chatId}) => ({status: turns[chatId] ?? "failed", reply: ""}),
                recordResult: async (input) => {
                    notes.push(`${input.worktreeId} ${input.chatId ?? "-"} ${input.notes}`);
                    return {files: 0, insertions: 0, deletions: 0};
                },
            };
            await expect(severalAgents.start({runtime: {host: failing, model: compareModel}, saver: new StoreCheckpointSaver(memoryStore()), threadId: "run-o", input: {folder: "/code/app", task: "t", accounts: "a,b,c"}})).rejects.toThrow("No agent finished, so there is nothing to compare.");
            expect(notes.sort()).toEqual(["wt-a chat-a Its turn ran out of time.", "wt-b chat-b Its turn was stopped.", "wt-c - no room for another chat"]);
        });

        it("compares an agent that did not report its tests, keeps only the first paragraph of its notes, and says when none is kept", async () => {
            const long = `${"Rewrote the session handling so that each test gets a file of its own. ".repeat(5)}\n\nMore detail follows.`;
            const run = copying({a: [long, "I could not run them."], b: ["Small change.", "Tests: 2 of 2 pass"]});
            const notes: Record<string, string> = {};
            const recording: CoordinatorHost = {
                ...run.host,
                recordResult: async (input) => {
                    notes[input.worktreeId] = input.notes ?? "";
                    return {files: 1, insertions: 1, deletions: 0};
                },
            };
            const asked: string[] = [];
            const comparing = new ScriptedChatModel((messages) => {
                asked.push(messages.at(-1)?.text ?? "");
                return {toolCalls: [{name: "choose", args: {choice: "wt-b", reason: "its tests pass"}}], usage: {input: 10, output: 2}};
            });
            const steps: PlaybookStepEvent[] = [];
            const store = memoryStore();
            const runtime = {host: recording, model: comparing, onStep: (event: PlaybookStepEvent) => steps.push(event)};
            await severalAgents.start({runtime, saver: new StoreCheckpointSaver(store), threadId: "run-p", input: {folder: "/code/app", task: "t", accounts: "a,b"}});
            const first = long.split("\n\n")[0]!.trim().replace(/\s+/g, " ");
            expect(notes["wt-a"]).toBe(`${first.slice(0, 279)}…`);
            expect(asked.at(-1)).toContain("wt-a: a · model. Tests: not reported.");
            expect(steps.some((step) => step.status === "done" && step.detail === "b · model: its tests pass")).toBe(true);

            const done = await severalAgents.resume({runtime, saver: new StoreCheckpointSaver(store), threadId: "run-p", answer: KEEP_NONE});
            expect(done).toMatchObject({status: "done", output: {kept: null}});
            expect(steps.some((step) => step.status === "done" && step.detail === "None kept; every copy removed")).toBe(true);
        });
    });
});
