/**
 * EGC Custom Tool: Git Summary
 *
 * Returns branch/status/log/diff details for the active repository.
 */

import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool"
import { execFileSync } from "child_process"

const DEFAULT_DEPTH = 5
const MAX_DEPTH = 1000
const MAX_BRANCH_NAME_LENGTH = 4096

const gitSummaryTool: ToolDefinition = tool({
  description:
    "Generate git summary with branch, status, recent commits, and optional diff stats.",
  args: {
    depth: tool.schema
      .number()
      .optional()
      .describe("Number of recent commits to include (default: 5)"),
    includeDiff: tool.schema
      .boolean()
      .optional()
      .describe("Include diff stats against base branch (default: true)"),
    baseBranch: tool.schema
      .string()
      .optional()
      .describe("Base branch for diff comparison (default: main)"),
  },
  async execute(args, context) {
    const cwd = context.worktree || context.directory
    const depth = positiveDepth(args.depth)
    const includeDiff = args.includeDiff ?? true
    const baseBranch = args.baseBranch ?? "main"

    const result: Record<string, string> = {
      branch: git(["branch", "--show-current"], cwd) || "unknown",
      status: git(["status", "--short"], cwd) || "clean",
      log: git(["log", "--oneline", `-${depth}`], cwd) || "no commits found",
    }

    if (includeDiff) {
      result.stagedDiff = git(["diff", "--cached", "--stat"], cwd) || ""
      // The base branch comes from the model, so git diff runs only with a
      // value git takes as a branch name, as one argument of its own and
      // closed by "--": a value with shell punctuation, a substitution or
      // the shape of an option never reaches a shell, and a name git refuses
      // skips the diff. An empty diff is an empty stat, not a failure.
      result.branchDiff = isBranchName(baseBranch, cwd)
        ? (git(["diff", "--stat", `${baseBranch}...HEAD`, "--"], cwd) ?? `unable to diff against ${baseBranch}`)
        : `unable to diff against ${baseBranch}: not a branch name`
    }

    return JSON.stringify(result)
  },
})

export default gitSummaryTool

// A depth that is not a positive whole number falls back to the default.
function positiveDepth(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return DEFAULT_DEPTH
  return Math.min(value, MAX_DEPTH)
}

// An empty name, or one longer than an argument should be, is refused here;
// the rest is judged by git check-ref-format --branch, run without a shell
// with the name as one argument, which refuses spaces, control characters,
// "..", "@{", a leading "-" and every other form git does not take as a
// branch, and which prints the name it took: a value it expands (the
// previous checkout, "@{-1}") comes back as another name and is refused too.
// A name it takes may still carry shell punctuation, harmless without a shell.
function isBranchName(name: string, cwd: string): boolean {
  if (name.length === 0 || name.length > MAX_BRANCH_NAME_LENGTH) return false
  try {
    // Only the line ending git appends is taken off: a trim would also take
    // a non-ASCII blank git accepts at either end and refuse a name it took.
    const taken = execFileSync("git", ["check-ref-format", "--branch", name], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).replace(/\r?\n$/, "") // NOSONAR typescript:S4036: git is resolved through PATH, the contract of every git call of the repository
    return taken === name
  } catch {
    return false
  }
}

// The output of one git command, trimmed, or null when git failed.
function git(args: string[], cwd: string): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim() // NOSONAR typescript:S4036: git is resolved through PATH, the contract of every git call of the repository
  } catch {
    return null
  }
}
