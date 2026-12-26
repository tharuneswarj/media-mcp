/**
 * How a tool call becomes a Workflow run.
 *
 * A Worker can't keep working after it has answered, so paid work happens in a Workflow. A tool's
 * work is a closure and can't be handed over. Instead, the request runs the tool up to the point
 * where it would start the work, and the Workflow runs the same tool with the same arguments again,
 * picking up the job already created and doing only the work.
 *
 * Paying twice is prevented in two places: the step never retries, and a job can be claimed once.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Deps, JobRecord, JobRunner, JobStore } from "../../src/types.js";
import { loadBrandKits, loadConfig } from "../../src/config.js";
import { INTERRUPTED, classifyGeminiError } from "../../src/core/errors.js";
import { makeGeminiClient } from "../../src/core/gemini/client.js";
import { registerTools, type ToolHost } from "../../src/server.js";
import { checkBatch } from "../../src/tools/batch.js";
import cardHtml from "../../dist/ui/card.html";
import type { Env } from "./env.js";
import { CloudStorage } from "./storage.js";
import { CloudJobs, CloudSessions } from "./stores.js";

export type JobParams =
  | { type: "run"; origin: string; tool: string; jobIds: string[] } // jobIds: all jobs the call made so far; the last one is this run's
  | { type: "poll"; origin: string; jobId: string };

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { type: string; text?: string }[] }>;
interface Call { tool: string; args: Record<string, unknown>; jobIds: string[] }

const ANSWER_WITHIN_MS = 40_000;
const calls = new AsyncLocalStorage<Call>();
const argsKey = (jobId: string) => `.calls/${jobId}.json`; // editor drawings can exceed a Workflow's 1 MiB of parameters

async function makeDeps(env: Env, origin: string, registry: JobStore, runner: JobRunner): Promise<Deps> {
  const storage = new CloudStorage(env, origin);
  return {
    config: loadConfig(env as unknown as Record<string, string | undefined>, ""),
    storage, registry, runner, sessions: new CloudSessions(env.DB),
    ai: makeGeminiClient(env.GEMINI_API_KEY, env.GEMINI_BASE_URL),
    brands: await loadBrandKits(storage).catch(() => ({})),
    cardHtml: () => cardHtml,
  };
}

const jobStore = (env: Env) => {
  const cap = Number(env.DAILY_CAP_USD);
  if (!(cap >= 0)) throw new Error("DAILY_CAP_USD is not set."); // never run without a cap
  return new CloudJobs(env.DB, cap);
};

/** Register the tools for one request. */
export async function registerCloudTools(server: ToolHost, env: Env, origin: string): Promise<void> {
  const jobs = jobStore(env);
  const registry: JobStore = Object.create(jobs, {
    create: { value: async (input: Parameters<JobStore["create"]>[0]) => {
      const job = await jobs.create(input);
      calls.getStore()?.jobIds.push(job.id);
      return job;
    } },
  });
  const launch = async (jobId: string, params: JobParams) => {
    try {
      await env.JOBS.create({ id: jobId, params });
    } catch (err) {
      await jobs.update(jobId, { state: "failed", error: { kind: "unknown", message: `Cloudflare could not start this job: ${err instanceof Error ? err.message : err}`, guidance: "Nothing was generated. Try again." } });
    }
  };
  const runner: JobRunner = {
    async start(jobId) {
      const call = calls.getStore();
      if (!call) throw new Error("A job was started outside a tool call.");
      await env.MEDIA.put(argsKey(jobId), JSON.stringify(call.args));
      await launch(jobId, { type: "run", origin, tool: call.tool, jobIds: [...call.jobIds] });
    },
    poll: (jobId) => launch(jobId, { type: "poll", origin, jobId }),
    async settle(jobId, ms) {
      for (const deadline = Date.now() + Math.min(ms, ANSWER_WITHIN_MS); Date.now() < deadline;) {
        const job = await jobs.get(jobId);
        if (!job || job.state === "complete" || job.state === "failed") return;
        await new Promise((r) => setTimeout(r, 1_500));
      }
    },
  };
  const deps = await makeDeps(env, origin, registry, runner);
  registerTools({
    registerResource: server.registerResource.bind(server),
    registerTool: ((name: string, config: never, handler: Handler) =>
      server.registerTool(name, config, ((args: Record<string, unknown>, extra: unknown) =>
        calls.run({ tool: name, args, jobIds: [] }, () => handler(args, extra))) as never)) as never,
  }, deps);
}

/** Run one tool for the library page, which uses the same editor as the card in Claude. */
export async function callTool(env: Env, origin: string, name: string, args: unknown): Promise<unknown> {
  let run: (() => Promise<unknown>) | undefined;
  await registerCloudTools({
    registerResource: (() => undefined) as never,
    registerTool: ((tool: string, config: { inputSchema: { parse(value: unknown): unknown } }, handler: (args: unknown, extra: unknown) => Promise<unknown>) => {
      if (tool === name) run = () => handler(config.inputSchema.parse(args), {});
    }) as never,
  }, env, origin);
  if (!run) throw new Error(`No tool ${name}.`);
  return run();
}

/** Ends a repeated tool call once its work has been picked up. */
class WorkTaken extends Error {}

/** Run one job's work by repeating the tool call that made it. */
async function runJob(env: Env, params: Extract<JobParams, { type: "run" }>): Promise<void> {
  const jobId = params.jobIds.at(-1) as string;
  const jobs = jobStore(env);
  if (!(await jobs.claim(jobId))) {
    const state = (await jobs.get(jobId))?.state;
    if (state === "complete" || state === "failed") return;
    throw new Error("Cloudflare restarted this job while it was running");
  }
  // Nothing has been paid for until the work starts, so these failures end the job without a charge.
  const refuse = (message: string) => jobs.update(jobId, { state: "failed", error: { kind: "invalid_input", message, guidance: "Nothing was generated. Try again." } });
  const args = await env.MEDIA.get(argsKey(jobId)).then((o) => o?.json<Record<string, unknown>>());
  if (!args) return void (await refuse("The request for this job is missing."));

  let next = 0;
  let work: Promise<void> | undefined;
  const registry: JobStore = Object.create(jobs, {
    create: { value: async (): Promise<JobRecord> => {
      const job = next < params.jobIds.length ? await jobs.get(params.jobIds[next++]) : undefined;
      if (!job) throw new WorkTaken();
      return job;
    } },
    // The job being run must not look like another one in its way.
    incomplete: { value: async () => (await jobs.incomplete()).filter((j) => !params.jobIds.includes(j.id)) },
  });
  const deps = await makeDeps(env, params.origin, registry, {
    start(id, run) { if (id === jobId) work = run(); },
    poll() { throw new WorkTaken(); },
    async settle() { throw new WorkTaken(); },
  });
  deps.enhancedPrompt = args.enhance_prompt ? (await jobs.get(jobId))?.prompt : undefined;

  const handlers = new Map<string, Handler>();
  registerTools({
    registerResource: (() => undefined) as never,
    registerTool: ((name: string, _config: unknown, handler: Handler) => { handlers.set(name, handler); }) as never,
  }, deps);
  let refusal: string | undefined;
  try {
    refusal = (await handlers.get(params.tool)?.(args, {}))?.content[0]?.text;
  } catch (err) {
    if (!(err instanceof WorkTaken)) refusal = err instanceof Error ? err.message : String(err);
  }
  if (!work) return void (await refuse(refusal ?? `The tool ${params.tool} did not start its work.`));
  await work;
}

export class MediaJobs extends WorkflowEntrypoint<Env, JobParams> {
  async run(event: WorkflowEvent<JobParams>, step: WorkflowStep): Promise<void> {
    const params = event.payload;
    if (params.type === "poll") return this.poll(params, step);
    const jobId = params.jobIds.at(-1) as string;
    try {
      await step.do("generate", { retries: { limit: 0, delay: "1 second" }, timeout: "30 minutes" }, () => runJob(this.env, params));
    } catch (err) {
      // startJob() records ordinary failures itself. What escapes is a run cut short (restart, time,
      // memory), when Google may already have been paid.
      const error = classifyGeminiError(new Error(`${INTERRUPTED}: ${err instanceof Error ? err.message : err}`));
      await step.do("record the failure", async () => {
        const jobs = jobStore(this.env);
        const job = await jobs.get(jobId);
        if (job && job.state !== "complete" && job.state !== "failed") await jobs.update(jobId, { state: "failed", error });
      });
    }
    await step.do("clean up", () => this.env.MEDIA.delete(argsKey(jobId)));
  }

  /** Batches take minutes to a day. Checking costs nothing, so this part may retry. */
  private async poll({ origin, jobId }: Extract<JobParams, { type: "poll" }>, step: WorkflowStep): Promise<void> {
    for (let i = 0; ; i++) {
      await step.sleep(`wait ${i}`, i < 30 ? "1 minute" : "5 minutes");
      const done = await step.do(`check ${i}`, { retries: { limit: 3, delay: "30 seconds" }, timeout: "10 minutes" }, async () => {
        const jobs = jobStore(this.env);
        const never = () => { throw new Error("A batch check can't start jobs."); };
        return checkBatch(await makeDeps(this.env, origin, jobs, { start: never, poll: never, settle: never }), jobId);
      });
      if (done) return;
    }
  }
}
