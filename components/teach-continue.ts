import type { JobRecord } from "@/src/core";

/** The job kinds the teacher waits for before it goes on (fork, owner): a
 *  figure or a demo is built to be taught WITH, and its delivery wakes the
 *  teacher by itself. Research and PDF briefs feed a lesson that keeps
 *  running, so they never hold Continue back. */
export const CONTINUE_WAITS_FOR: readonly JobRecord["kind"][] = ["visual", "demo"];

/** True while a figure or demo of this chat is still being built —
 *  Continue would move on without it. */
export function continueWaitsForJob(jobs: readonly Pick<JobRecord, "kind" | "status">[]): boolean {
	return jobs.some((job) => CONTINUE_WAITS_FOR.includes(job.kind) && job.status === "running");
}
