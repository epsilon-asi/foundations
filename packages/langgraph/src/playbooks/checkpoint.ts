import {MemorySaver} from "@langchain/langgraph";

/** Where a run's checkpoints are kept: the app's own database, through its host. One text per run. */
export interface CheckpointStore {
    load(threadId: string): Promise<string | undefined>;
    save(threadId: string, data: string): Promise<void>;
}

type Stored = Record<string, Record<string, [Uint8Array, Uint8Array, string | undefined]>>;
type Written = Record<string, [string, string, Uint8Array, string]>;

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));
/** The run a stored write belongs to: LangGraph keys them by a JSON list that starts with it. */
const threadOf = (key: string): string => (JSON.parse(key) as [string])[0];

/**
 * LangGraph's in-memory checkpointer, with each run's checkpoints written through to a store after every change and
 * read back before the run goes on. So a run survives a restart: its graph resumes where it stopped, waiting for an
 * answer included. A run is one thread.
 */
export class StoreCheckpointSaver extends MemorySaver {
    readonly #store: CheckpointStore;

    constructor(store: CheckpointStore) {
        super();
        this.#store = store;
    }

    /** Reads a run's checkpoints back from the store, before it goes on. */
    async hydrate(threadId: string): Promise<void> {
        const data = await this.#store.load(threadId);
        if (data === undefined) {
            return;
        }
        const parsed = JSON.parse(data) as {
            storage: Record<string, Record<string, [string, string, string | null]>>;
            writes: Record<string, Record<string, [string, string, string, string]>>;
        };
        const storage: Stored = Object.create(null);
        for (const [namespace, checkpoints] of Object.entries(parsed.storage)) {
            storage[namespace] = Object.create(null);
            for (const [id, [checkpoint, metadata, parent]] of Object.entries(checkpoints)) {
                storage[namespace]![id] = [fromBase64(checkpoint), fromBase64(metadata), parent ?? undefined];
            }
        }
        (this.storage as unknown as Record<string, Stored>)[threadId] = storage;
        for (const [outer, inner] of Object.entries(parsed.writes)) {
            const written: Written = Object.create(null);
            for (const [key, [taskId, channel, value, taskPath]] of Object.entries(inner)) {
                written[key] = [taskId, channel, fromBase64(value), taskPath];
            }
            (this.writes as unknown as Record<string, Written>)[outer] = written;
        }
    }

    override async put(...args: Parameters<MemorySaver["put"]>): ReturnType<MemorySaver["put"]> {
        const saved = await super.put(...args);
        await this.#persist(String(args[0].configurable?.["thread_id"]));
        return saved;
    }

    override async putWrites(...args: Parameters<MemorySaver["putWrites"]>): ReturnType<MemorySaver["putWrites"]> {
        await super.putWrites(...args);
        await this.#persist(String(args[0].configurable?.["thread_id"]));
    }

    /** Called after LangGraph has stored the change, which it refuses without a run's id. */
    async #persist(threadId: string): Promise<void> {
        const storage: Record<string, Record<string, [string, string, string | null]>> = {};
        for (const [namespace, checkpoints] of Object.entries((this.storage as unknown as Record<string, Stored>)[threadId] ?? {})) {
            storage[namespace] = {};
            for (const [id, [checkpoint, metadata, parent]] of Object.entries(checkpoints)) {
                storage[namespace]![id] = [toBase64(checkpoint), toBase64(metadata), parent ?? null];
            }
        }
        const writes: Record<string, Record<string, [string, string, string, string]>> = {};
        for (const [outer, inner] of Object.entries(this.writes as unknown as Record<string, Written>)) {
            if (threadOf(outer) !== threadId) {
                continue;
            }
            writes[outer] = {};
            for (const [key, [taskId, channel, value, taskPath]] of Object.entries(inner)) {
                writes[outer]![key] = [taskId, channel, toBase64(value), taskPath];
            }
        }
        await this.#store.save(threadId, JSON.stringify({storage, writes}));
    }
}
