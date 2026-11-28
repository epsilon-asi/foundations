import {z} from "zod/v4";
import {chatTurn, compareResults, decide, definePlaybook, fanOut, KEEP_NONE, keepCopy, type Playbook, startChat, waitForYou} from "./framework.js";

/** "Fix the tests until they pass" (decision 383): the tests in the chat's own folder, fixed and run again, up to a number of rounds. */
export const fixTests = definePlaybook({
    id: "fix-tests",
    title: "Fix the tests until they pass",
    description: "Runs the tests in a chat, fixes what fails, and runs them again, up to a number of rounds.",
    input: z.object({chat: z.string().min(1).describe("The chat whose folder holds the tests"), maxRounds: z.number().int().min(1).max(5).default(3).describe("Rounds")}),
    output: z.object({passed: z.boolean(), rounds: z.number()}),
})
    .step("run", chatTurn({title: "Run the tests", chat: (s) => s.in.chat, prompt: () => "Run the project's tests and report what fails, if anything."}))
    .step(
        "judge",
        decide("Did every test pass?", {yes: "All tests passed", no: "Something still fails"}, {context: (s) => `The chat's report:\n${s.state.run.reply}`}),
    )
    .branch("judge", {yes: "done", no: "fix"})
    .step("fix", chatTurn({title: "Fix what failed", chat: (s) => s.in.chat, prompt: (s) => `Fix what failed:\n${s.state.run.reply}`}))
    .loop("fix", "run", {times: (s) => s.in.maxRounds})
    .end("done", (s) => ({passed: s.state.judge.choice === "yes", rounds: s.loops["run"]!}), "Done, or fix again");

/** "Review my changes": a chat on the account and folder given reads the changes there and writes a review. */
export const reviewChanges = definePlaybook({
    id: "review-changes",
    title: "Review my changes",
    description: "Starts a chat in a folder that reads what changed and writes a review: risks, missing tests, things to tidy.",
    input: z.object({account: z.string().min(1).describe("Account"), folder: z.string().min(1).describe("Folder")}),
    output: z.object({review: z.string(), chat: z.string()}),
})
    .step("open", startChat({title: "Start a chat in the folder", account: (s) => s.in.account, folder: (s) => s.in.folder}))
    .step(
        "review",
        chatTurn({
            title: "Review the changes",
            chat: (s) => s.state.open.chatId,
            prompt: () =>
                "Review the uncommitted changes in this folder (git diff and git status). Change nothing. Report risks, missing tests and things to tidy, most important first.",
        }),
    )
    .end("done", (s) => ({review: s.state.review.reply, chat: s.state.open.chatId}));

/**
 * "Same task, several agents" (your answer 3; Centra 2.9): one task on several accounts, each in its own copy of the
 * folder; the results compared, with the one the coordinator would keep; and the one you keep brought in.
 */
export const severalAgents = definePlaybook({
    id: "several-agents",
    title: "Same task, several agents",
    description: "Runs one task on several accounts, each in its own copy of the folder, compares what each did, and brings in the one you keep.",
    input: z.object({
        folder: z.string().min(1).describe("Folder"),
        task: z.string().min(1).describe("Task"),
        accounts: z.string().min(1).describe("Accounts"),
    }),
    output: z.object({kept: z.string().nullable(), recommended: z.string(), agents: z.number()}),
})
    .step(
        "agents",
        fanOut({
            title: "Each agent works in its own copy",
            folder: (s) => s.in.folder,
            task: (s) => s.in.task,
            accounts: (s) =>
                s.in.accounts
                    .split(",")
                    .map((one) => one.trim())
                    .filter((one) => one !== ""),
        }),
    )
    .step("compare", compareResults({title: "Compare the results", agents: (s) => s.state.agents.agents}))
    .step(
        "choose",
        waitForYou({
            title: "Keep one",
            question: (s) => `Which copy do you keep? ${s.state.compare.label} is recommended: ${s.state.compare.reason}. Keeping one brings its changes into ${s.in.folder} and removes the other copies.`,
            options: (s) => [...s.state.agents.agents.filter((agent) => agent.finished).map((agent) => `Keep ${agent.label}`), KEEP_NONE],
        }),
    )
    .step("keep", keepCopy({title: "Bring in the one kept", choice: (s) => s.state.choose.answer}))
    .end("done", (s) => ({kept: s.state.keep.kept, recommended: s.state.compare.label, agents: s.state.agents.agents.length}));

/** Every playbook, as the app lists them and offers them to the coordinator. One file each would be added here. */
export const PLAYBOOKS: readonly Playbook<any, any>[] = [fixTests, reviewChanges, severalAgents];
