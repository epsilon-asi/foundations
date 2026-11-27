import {ToolMessage} from "@langchain/core/messages";
import {afterEach, describe, expect, it} from "vitest";
import {
    COORDINATOR_TOOL_NAMES,
    coordinatorTools,
    createCoordinatorModel,
    DEFAULT_COORDINATOR_MODEL,
    listCoordinatorModels,
    OPENAI_ADDRESS,
    runCoordinatorTurn,
    ScriptedChatModel,
    type CoordinatorHost,
} from "../../src/index.js";

/** A host that records what it was asked, refuses one account, and answers turns from a script. */
function fakeHost() {
    const asked: string[] = [];
    const host: CoordinatorHost = {
        listAccounts: async () => {
            asked.push("listAccounts");
            return [{id: "claude-work", label: "Work", provider: "claude", mayRead: true, mayAct: true}];
        },
        listChats: async (input) => {
            asked.push(`listChats ${JSON.stringify(input)}`);
            return [];
        },
        readChat: async ({chatId}) => {
            asked.push(`readChat ${chatId}`);
            return {chat: {chatId, accountId: "claude-work", title: "A chat", folder: "/code/app", status: "idle"}, messages: [{from: "agent", text: "hello"}]};
        },
        filesChanged: async ({chatId}) => {
            asked.push(`filesChanged ${chatId}`);
            return {chat: {chatId, accountId: "claude-work", title: "A chat", folder: "/code/app", status: "idle"}, files: [{path: "src/a.ts", insertions: 4, deletions: 2, reverted: false}]};
        },
        startChat: async ({accountId, folder, mode}) => {
            asked.push(`startChat ${accountId} ${folder ?? ""}${mode === undefined ? "" : ` ${mode}`}`);
            if (accountId !== "claude-work") {
                throw new Error(`The coordinator may not act in "${accountId}".`);
            }
            return {chatId: "chat-1", accountId, title: "New chat", folder, status: "idle"};
        },
        sendAsYou: async ({chatId, text}) => void asked.push(`sendAsYou ${chatId} ${text}`),
        waitForTurn: async ({chatId}) => {
            asked.push(`waitForTurn ${chatId}`);
            return {status: "completed", reply: "All 12 tests pass."};
        },
        stopTurn: async ({chatId}) => {
            asked.push(`stopTurn ${chatId}`);
            return {stopped: true};
        },
        askYou: async ({question}) => {
            asked.push(`askYou ${question}`);
            return {answer: "Yes"};
        },
    };
    return {host, asked};
}

describe("the coordinator's turn", () => {
    it("answers with words alone when it needs no tool, and counts its tokens", async () => {
        const model = new ScriptedChatModel([{text: "Hello. What shall I do?", usage: {input: 40, output: 6}}]);
        const result = await runCoordinatorTurn({model, instructions: "You coordinate chats.", history: [{from: "you", text: "Hi"}]});
        expect(result).toEqual({reply: "Hello. What shall I do?", steps: [], usage: {inputTokens: 40, outputTokens: 6, modelCalls: 1}});
        expect(model.calls[0]?.map((message) => message.getType())).toEqual(["system", "human"]);
        expect(model.calls[0]?.[0]?.text).toBe("You coordinate chats.");
    });

    it("carries the chat so far, yours and its own messages, in order", async () => {
        const model = new ScriptedChatModel([{text: "Done."}]);
        await runCoordinatorTurn({
            model,
            instructions: "x",
            history: [
                {from: "you", text: "one"},
                {from: "coordinator", text: "two"},
                {from: "you", text: "three"},
            ],
        });
        expect(model.calls[0]?.slice(1).map((message) => `${message.getType()}:${message.text}`)).toEqual(["human:one", "ai:two", "human:three"]);
    });

    it("calls the host's tools until it can answer: starts a chat, sends as you, waits for the turn", async () => {
        const {host, asked} = fakeHost();
        const model = new ScriptedChatModel([
            {toolCalls: [{name: "start_chat", args: {accountId: "claude-work", folder: "/code/app"}}], usage: {input: 100, output: 10}},
            {toolCalls: [{name: "send_message", args: {chatId: "chat-1", text: "Run the tests."}}], usage: {input: 150, output: 12}},
            {text: "The chat on Work says all 12 tests pass.", usage: {input: 200, output: 14}},
        ]);
        const result = await runCoordinatorTurn({model, instructions: "x", history: [{from: "you", text: "Run the tests on Work."}], tools: coordinatorTools(host)});
        expect(asked).toEqual(["startChat claude-work /code/app", "sendAsYou chat-1 Run the tests.", "waitForTurn chat-1"]);
        expect(result.reply).toBe("The chat on Work says all 12 tests pass.");
        expect(result.steps.map(({name, failed}) => ({name, failed}))).toEqual([
            {name: "start_chat", failed: false},
            {name: "send_message", failed: false},
        ]);
        expect(JSON.parse(result.steps[1]?.output ?? "{}")).toEqual({status: "completed", reply: "All 12 tests pass."});
        expect(result.usage).toEqual({inputTokens: 450, outputTokens: 36, modelCalls: 3});
    });

    it("tells the model when the app refuses a call, and the model sees why", async () => {
        const {host} = fakeHost();
        const model = new ScriptedChatModel([{toolCalls: [{name: "start_chat", args: {accountId: "codex-client"}}]}, {text: "I may not act in that account."}]);
        const result = await runCoordinatorTurn({model, instructions: "x", history: [{from: "you", text: "Start a chat on Client."}], tools: coordinatorTools(host)});
        expect(result.steps).toHaveLength(1);
        expect(result.steps[0]?.failed).toBe(true);
        const seen = model.calls[1]?.find((message): message is ToolMessage => message instanceof ToolMessage);
        expect(seen?.text).toContain('The coordinator may not act in "codex-client".');
        expect(result.reply).toBe("I may not act in that account.");
    });

    it("can send without waiting, wait on its own, read, list, stop and ask you", async () => {
        const {host, asked} = fakeHost();
        const model = new ScriptedChatModel([
            {
                toolCalls: [
                    {name: "list_accounts", args: {}},
                    {name: "list_chats", args: {accountId: "claude-work", limit: 5}},
                    {name: "read_chat", args: {chatId: "chat-1", last: 3}},
                    {name: "files_changed", args: {chatId: "chat-1"}},
                    {name: "send_message", args: {chatId: "chat-1", text: "go", wait: false}},
                    {name: "wait_for_turn", args: {chatId: "chat-1"}},
                    {name: "stop_turn", args: {chatId: "chat-1"}},
                    {name: "ask_user", args: {question: "Merge it?", options: ["Yes", "No"]}},
                ],
            },
            {text: "Done."},
        ]);
        const result = await runCoordinatorTurn({model, instructions: "x", history: [{from: "you", text: "Everything."}], tools: coordinatorTools(host)});
        expect(asked).toEqual([
            "listAccounts",
            'listChats {"accountId":"claude-work","limit":5}',
            "readChat chat-1",
            "filesChanged chat-1",
            "sendAsYou chat-1 go",
            "waitForTurn chat-1",
            "stopTurn chat-1",
            "askYou Merge it?",
        ]);
        expect(result.steps.find((step) => step.name === "send_message")?.output).toBe('{"sent":true}');
        expect(result.steps.find((step) => step.name === "ask_user")?.output).toBe('{"answer":"Yes"}');
        expect(JSON.parse(result.steps.find((step) => step.name === "files_changed")?.output ?? "null")).toMatchObject({files: [{path: "src/a.ts", insertions: 4, deletions: 2, reverted: false}]});
        expect(coordinatorTools(host).map((one) => one.name)).toEqual([...COORDINATOR_TOOL_NAMES]);
    });

    it("stops after its limit of steps, and says so", async () => {
        const {host} = fakeHost();
        const model = new ScriptedChatModel(() => ({toolCalls: [{name: "list_accounts", args: {}}]}));
        await expect(runCoordinatorTurn({model, instructions: "x", history: [{from: "you", text: "Loop."}], tools: coordinatorTools(host), maxSteps: 3})).rejects.toThrow(
            "The coordinator stopped after 3 steps without an answer.",
        );
    });

    it("passes on a failure of its model as it is", async () => {
        const broken = {invoke: async () => Promise.reject(new Error("The model is unreachable."))};
        await expect(runCoordinatorTurn({model: broken, instructions: "x", history: [{from: "you", text: "hi"}]})).rejects.toThrow("The model is unreachable.");
    });

    it("works with a model that takes no tools", async () => {
        const plain = {invoke: async () => new ScriptedChatModel([{text: "plain"}]).invoke("x")};
        const result = await runCoordinatorTurn({model: plain, instructions: "x", history: [{from: "you", text: "hi"}], tools: coordinatorTools(fakeHost().host)});
        expect(result.reply).toBe("plain");
    });
});

describe("the scripted model", () => {
    it("says so when its script has run out", async () => {
        const model = new ScriptedChatModel([]);
        await expect(model.invoke("hi")).rejects.toThrow("The scripted model has no reply left.");
        expect(model._llmType()).toBe("scripted");
    });
});

describe("the coordinator's model", () => {
    const saved = {...process.env};
    afterEach(() => {
        process.env = {...saved};
    });

    /** Answers like OpenAI would, and records where each request went and with what key. */
    function recordingFetch(body: unknown) {
        const seen: {url: string; auth: string | null}[] = [];
        const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const headers = new Headers(init?.headers);
            seen.push({url, auth: headers.get("authorization")});
            return new Response(JSON.stringify(body), {status: 200, headers: {"content-type": "application/json"}});
        }) as typeof globalThis.fetch;
        return {fetch, seen};
    }

    it("goes to OpenAI's own address with the key it is given, whatever the environment says", async () => {
        process.env["OPENAI_BASE_URL"] = "https://elsewhere.example/v1";
        process.env["OPENAI_API_KEY"] = "sk-from-the-shell";
        const {fetch, seen} = recordingFetch({
            id: "resp_1",
            object: "response",
            created_at: 1,
            status: "completed",
            model: "gpt-6.2-sol",
            output: [{type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{type: "output_text", text: "hi", annotations: []}]}],
            usage: {input_tokens: 3, output_tokens: 1, total_tokens: 4},
        });
        const model = createCoordinatorModel({apiKey: "sk-handed-over", fetch});
        const reply = await model.invoke("hello");
        expect(reply.text).toBe("hi");
        expect(seen).toHaveLength(1);
        expect(seen[0]?.url.startsWith(`${OPENAI_ADDRESS}/`)).toBe(true);
        expect(seen[0]?.auth).toBe("Bearer sk-handed-over");
        expect(model.model).toBe(DEFAULT_COORDINATOR_MODEL);
    });

    it("lists the chat models the key can use, from OpenAI's own address", async () => {
        process.env["OPENAI_BASE_URL"] = "https://elsewhere.example/v1";
        const {fetch, seen} = recordingFetch({object: "list", data: [{id: "whisper-1"}, {id: "gpt-6.2-sol"}, {id: "o5-mini"}, {id: "gpt-5.5"}, {id: "dall-e-3"}]});
        expect(await listCoordinatorModels({apiKey: "sk-handed-over", fetch})).toEqual(["gpt-5.5", "gpt-6.2-sol", "o5-mini"]);
        expect(seen[0]?.url).toBe(`${OPENAI_ADDRESS}/models`);
    });

    it("is made with the default model when none is named, without asking OpenAI for anything", () => {
        expect(createCoordinatorModel({apiKey: "sk-handed-over"}).model).toBe(DEFAULT_COORDINATOR_MODEL);
        expect(createCoordinatorModel({apiKey: "sk-handed-over", model: "gpt-5.5"}).model).toBe("gpt-5.5");
    });

    it("refuses to start without a key", async () => {
        expect(() => createCoordinatorModel({apiKey: " "})).toThrow("The coordinator needs an OpenAI API key.");
        await expect(listCoordinatorModels({apiKey: ""})).rejects.toThrow("The coordinator needs an OpenAI API key.");
    });
});
