/**
 * The learning pass from the people's own replies, as the daily job runs it (item 2) and the Command Center starts it
 * on demand (item 6, learn_from_replies): one runner, set by the learning service when it loads. Kept apart so either
 * side builds and tests alone; with no runner set, the Command Center's action fails with "learning_unavailable".
 */
export interface LearningRunArgs {
  tenantId: string;
  dateFrom: Date;
  dateTo: Date;
  trigger: "daily" | "command_center";
  requestedByUserId?: string | null;
  aiAgentId?: string | null;
}
export interface LearningOutcome {
  runId: string;
  status: "done" | "failed";
  items: number;
  conflicts: number;
  duplicates: number;
  reason?: string;
}
export type LearningRunner = (args: LearningRunArgs) => Promise<{ runId: string; done: Promise<LearningOutcome> }>;

let runner: LearningRunner | null = null;
export function setLearningRunner(fn: LearningRunner | null): void {
  runner = fn;
}
export function learningRunner(): LearningRunner | null {
  return runner;
}
