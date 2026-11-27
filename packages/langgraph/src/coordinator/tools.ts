import {tool} from "@langchain/core/tools";
import {z} from "zod/v4";
import {PLAYBOOKS} from "../playbooks/library.js";
import type {CoordinatorHost} from "./host.js";

const answer = (value: unknown): string => JSON.stringify(value ?? null);

/**
 * The coordinator's tools: the host's calls and nothing else. Each answers in JSON. A call the app refuses throws,
 * and the model is told so in the tool's answer, so it knows it was refused and why.
 */
export function coordinatorTools(host: CoordinatorHost) {
    return [
        tool(async () => answer(await host.listAccounts()), {
            name: "list_accounts",
            description: "Lists the accounts you may see, with whether you may read their chats and whether you may act in them.",
            schema: z.object({}),
        }),
        tool(async ({accountId, limit}) => answer(await host.listChats({accountId, limit})), {
            name: "list_chats",
            description: "Lists chats you may read, newest first, optionally on one account.",
            schema: z.object({accountId: z.string().optional(), limit: z.number().int().min(1).max(50).optional()}),
        }),
        tool(async ({chatId, last}) => answer(await host.readChat({chatId, last})), {
            name: "read_chat",
            description: "Reads a chat's last messages.",
            schema: z.object({chatId: z.string(), last: z.number().int().min(1).max(50).optional()}),
        }),
        tool(async ({chatId}) => answer(await host.filesChanged({chatId})), {
            name: "files_changed",
            description: "Lists the files a chat's agent changed, newest first, with the lines each put in and took out. Changes made by shell commands are not listed.",
            schema: z.object({chatId: z.string()}),
        }),
        tool(async ({accountId, folder, model, mode}) => answer(await host.startChat({accountId, folder, model, mode})), {
            name: "start_chat",
            description: "Starts a chat on an account you may act in, in a folder (or none), and returns it. It starts in the mode that asks first; name another mode only if you were allowed it.",
            schema: z.object({accountId: z.string(), folder: z.string().optional(), model: z.string().optional(), mode: z.string().optional()}),
        }),
        tool(
            async ({chatId, text, wait, timeoutSeconds}) => {
                await host.sendAsYou({chatId, text});
                return answer(wait === false ? {sent: true} : await host.waitForTurn({chatId, timeoutSeconds}));
            },
            {
                name: "send_message",
                description: "Sends a message to a chat as the user, and by default waits for the agent's turn to end and returns its reply.",
                schema: z.object({chatId: z.string(), text: z.string().min(1), wait: z.boolean().optional(), timeoutSeconds: z.number().int().min(5).max(3600).optional()}),
            },
        ),
        tool(async ({chatId, timeoutSeconds}) => answer(await host.waitForTurn({chatId, timeoutSeconds})), {
            name: "wait_for_turn",
            description: "Waits for a chat's turn to end and returns the agent's reply.",
            schema: z.object({chatId: z.string(), timeoutSeconds: z.number().int().min(5).max(3600).optional()}),
        }),
        tool(async ({chatId}) => answer(await host.stopTurn({chatId})), {
            name: "stop_turn",
            description: "Stops a chat's turn.",
            schema: z.object({chatId: z.string()}),
        }),
        tool(async ({question, options}) => answer(await host.askYou({question, options})), {
            name: "ask_user",
            description: "Asks the user a question and waits for the answer. Use it when you need a decision only they can make.",
            schema: z.object({question: z.string().min(1), options: z.array(z.string()).max(6).optional()}),
        }),
        ...(host.runPlaybook === undefined ? [] : [playbookTool(host)]),
    ];
}

/** Runs one of the playbooks, by id, with its input. Offered only where the host can run them. */
function playbookTool(host: CoordinatorHost) {
    const listed = PLAYBOOKS.map((playbook) => `${playbook.id} (${playbook.title}): ${playbook.description} Input: ${JSON.stringify(z.toJSONSchema(playbook.input as z.ZodType).properties)}`).join("\n");
    return tool(async ({id, input}) => answer(await host.runPlaybook?.({id, input})), {
        name: "run_playbook",
        description: `Runs a playbook as a run the user can follow, and returns how it ended. The playbooks:\n${listed}`,
        schema: z.object({id: z.enum(PLAYBOOKS.map((playbook) => playbook.id) as [string, ...string[]]), input: z.record(z.string(), z.unknown())}),
    });
}

/** The names of the coordinator's tools, in order. */
export const COORDINATOR_TOOL_NAMES = ["list_accounts", "list_chats", "read_chat", "files_changed", "start_chat", "send_message", "wait_for_turn", "stop_turn", "ask_user"] as const;
