/**
 * Formatting helpers for the read-only `git` tool (vscode-git-tool.ts).
 * Kept free of `vscode` imports so they can be unit tested.
 */
import * as path from "path"

export interface GitUriLike {
	readonly fsPath: string
}

/** Subset of `Change` from VS Code's git.d.ts. */
export interface GitChangeLike {
	readonly uri: GitUriLike
	readonly originalUri: GitUriLike
	readonly renameUri?: GitUriLike
	readonly status: number
}

/** Subset of `Commit` from VS Code's git.d.ts. */
export interface GitCommitLike {
	readonly hash: string
	readonly message: string
	readonly parents: readonly string[]
	readonly authorDate?: Date
	readonly authorName?: string
	readonly authorEmail?: string
}

/** Max characters a single git tool call returns; beyond this the middle is elided. */
export const MAX_GIT_OUTPUT_CHARS = 48_000

/** Mirrors the order of the `Status` const enum in VS Code's git.d.ts. */
const GIT_STATUS_NAMES = [
	"index modified",
	"index added",
	"index deleted",
	"index renamed",
	"index copied",
	"modified",
	"deleted",
	"untracked",
	"ignored",
	"intent to add",
	"intent to rename",
	"type changed",
	"added by us",
	"added by them",
	"deleted by us",
	"deleted by them",
	"both added",
	"both deleted",
	"both modified",
] as const

const INDEX_PREFIX = "index "

/**
 * Human-readable status name. The Git extension reports commit-to-commit and
 * commit-to-working-tree comparisons with the INDEX_* codes, so `comparison`
 * drops the "index " prefix there; it only means "staged" in repository status.
 */
export function gitStatusName(status: number, comparison = false): string {
	const name: string | undefined = GIT_STATUS_NAMES[status]
	if (name === undefined) {
		return `unknown (${status})`
	}
	return comparison && name.startsWith(INDEX_PREFIX) ? name.slice(INDEX_PREFIX.length) : name
}

/** True when `target` is `dir` itself or inside it. */
export function isInsideDirectory(dir: string, target: string): boolean {
	const relative = path.relative(dir, target)
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** Repository-relative POSIX path, or the absolute path when outside the repository. */
export function toRepoRelative(repoRoot: string, fsPath: string): string {
	const display = isInsideDirectory(repoRoot, fsPath) ? path.relative(repoRoot, fsPath) || "." : fsPath
	return display.replace(/\\/g, "/")
}

/** `comparison` marks a diff between refs (not repository status); see `gitStatusName`. */
export function formatChanges(
	repoRoot: string,
	title: string,
	changes: readonly GitChangeLike[],
	comparison = false,
): string | undefined {
	if (changes.length === 0) {
		return undefined
	}
	const lines = changes.map((change) => {
		const target = toRepoRelative(repoRoot, change.uri.fsPath)
		const original = toRepoRelative(repoRoot, change.originalUri.fsPath)
		const renamedFrom = original !== target ? ` (from ${original})` : ""
		return `  ${gitStatusName(change.status, comparison)}: ${target}${renamedFrom}`
	})
	return `${title} (${changes.length}):\n${lines.join("\n")}`
}

function formatAuthor(commit: GitCommitLike): string {
	if (!commit.authorName) {
		return "unknown author"
	}
	return commit.authorEmail ? `${commit.authorName} <${commit.authorEmail}>` : commit.authorName
}

function formatDate(date: Date | undefined): string {
	return date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : "unknown date"
}

/** One line per commit for `log`. */
export function formatCommitLine(commit: GitCommitLike): string {
	const subject = commit.message.split("\n", 1)[0]
	return `${commit.hash.slice(0, 12)} ${formatDate(commit.authorDate).slice(0, 10)} ${formatAuthor(commit)}: ${subject}`
}

/** Full header for `show`. */
export function formatCommitHeader(commit: GitCommitLike): string {
	const lines = [`commit ${commit.hash}`]
	if (commit.parents.length > 1) {
		lines.push(`merge: ${commit.parents.map((parent) => parent.slice(0, 12)).join(" ")}`)
	}
	lines.push(`author: ${formatAuthor(commit)}`, `date: ${formatDate(commit.authorDate)}`, "", commit.message.trim())
	return lines.join("\n")
}

/** Max characters of git's stderr surfaced in an error message. */
export const MAX_GIT_ERROR_DETAIL_CHARS = 2_000

function readField(error: object, key: string): unknown {
	return Object.getOwnPropertyDescriptor(error, key)?.value
}

/**
 * Message for an error thrown by a Git extension call. The extension throws a
 * `GitError` whose `message` is just "Failed to execute git"; git's own reason
 * lives on `stderr` (plus `exitCode` and `gitErrorCode`). `GitError` is not part
 * of the extension's public API, so its fields are read defensively and anything
 * missing falls back to the plain message.
 */
export function describeGitError(error: unknown): string {
	// GitError may not extend Error (it is internal to the Git extension), so accept any object.
	if (!error || typeof error !== "object") {
		return String(error)
	}
	const rawMessage = error instanceof Error ? error.message : readField(error, "message")
	const message = typeof rawMessage === "string" && rawMessage ? rawMessage : "Git command failed"
	const stderr = readField(error, "stderr")
	const exitCode = readField(error, "exitCode")
	const code = readField(error, "gitErrorCode")
	const qualifiers = [
		typeof exitCode === "number" ? `exit code ${exitCode}` : undefined,
		typeof code === "string" && code ? code : undefined,
	].filter((part): part is string => part !== undefined)
	const detail = typeof stderr === "string" ? stderr.trim() : ""
	if (qualifiers.length === 0 && !detail) {
		return message
	}
	const head = qualifiers.length > 0 ? `${message} (${qualifiers.join(", ")})` : message
	if (!detail) {
		return head
	}
	const clipped =
		detail.length > MAX_GIT_ERROR_DETAIL_CHARS ? `${detail.slice(0, MAX_GIT_ERROR_DETAIL_CHARS)}\n[... truncated]` : detail
	return `${head}:\n${clipped}`
}

export function truncateGitOutput(text: string, maxChars = MAX_GIT_OUTPUT_CHARS): string {
	if (text.length <= maxChars) {
		return text
	}
	const head = Math.ceil(maxChars / 2)
	const tail = Math.max(1, maxChars - head)
	return (
		`${text.slice(0, head)}\n` +
		`[... output truncated: ${text.length} chars total. Narrow the request with path, ref, or max_entries ...]\n` +
		text.slice(-tail)
	)
}
