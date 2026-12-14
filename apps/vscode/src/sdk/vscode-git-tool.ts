/**
 * Read-only `git` tool backed by VS Code's built-in Git extension (vscode.git).
 *
 * The extension already tracks repository state for the Source Control view, so
 * status/diff/log/blame come from it instead of the agent shelling out through
 * run_commands. Only read operations of the Git API are exposed; approval follows
 * the "Read files" auto-approve setting (see sdk-tool-policies.ts).
 *
 * The tool is VS Code-only: the session host does not add it on the standalone
 * (JetBrains/CLI) build, nor when the Git extension is unavailable. When the Git
 * extension positively reports that the workspace is not a repository, the session
 * gets a system prompt note telling the model not to use git at all.
 *
 * This module has no `vscode` import; the adapter lives in hosts/vscode/git-api.ts.
 */
import { type AgentTool, createTool } from "@cline/shared"
import * as path from "path"
import {
	describeGitError,
	formatChanges,
	formatCommitHeader,
	formatCommitLine,
	type GitChangeLike,
	type GitCommitLike,
	isInsideDirectory,
	toRepoRelative,
	truncateGitOutput,
} from "./vscode-git-format"

export const GIT_TOOL_NAME = "git"

export const GIT_TOOL_ACTIONS = ["status", "diff", "show", "log", "blame"] as const
export type GitToolAction = (typeof GIT_TOOL_ACTIONS)[number]

/** Read-only subset of `Repository` from VS Code's git.d.ts. */
export interface GitRepositoryLike {
	readonly rootUri: { readonly fsPath: string }
	readonly state: {
		readonly HEAD?: {
			readonly name?: string
			readonly commit?: string
			readonly upstream?: { readonly remote: string; readonly name: string }
			readonly ahead?: number
			readonly behind?: number
		}
		readonly remotes: readonly { readonly name: string; readonly fetchUrl?: string; readonly pushUrl?: string }[]
		readonly mergeChanges: readonly GitChangeLike[]
		readonly indexChanges: readonly GitChangeLike[]
		readonly workingTreeChanges: readonly GitChangeLike[]
		readonly untrackedChanges?: readonly GitChangeLike[]
	}
	/** Refreshes `state` (runs `git status`). */
	status(): Promise<void>
	diff(cached?: boolean): Promise<string>
	diffWithHEAD(path: string): Promise<string>
	diffIndexWithHEAD(path: string): Promise<string>
	diffWith(ref: string, path?: string): Promise<string | GitChangeLike[]>
	diffBetween(ref1: string, ref2: string, path?: string): Promise<string | GitChangeLike[]>
	show(ref: string, path: string): Promise<string>
	getCommit(ref: string): Promise<GitCommitLike>
	log(options?: {
		maxEntries?: number
		path?: string
		range?: string
		author?: string
		grep?: string
	}): Promise<GitCommitLike[]>
	blame(path: string): Promise<string>
}

/** Host seam over the Git extension API, keyed by filesystem paths. */
export interface GitApiAdapter {
	/** Resolves true once the Git extension has finished its initial repository scan. */
	waitUntilReady(timeoutMs: number): Promise<boolean>
	repositories(): readonly GitRepositoryLike[]
	/** The open repository containing `fsPath`, if any. */
	getRepository(fsPath: string): GitRepositoryLike | undefined
	/**
	 * Root of the repository containing `fsPath` even if VS Code has not opened it:
	 * a path, `null` when `fsPath` is not in a repository, `undefined` when unknown.
	 */
	getRepositoryRoot(fsPath: string): Promise<string | null | undefined>
}

export interface VscodeGitIntegration {
	tools: AgentTool[]
	/** Extra system prompt section, set only when the workspace is known not to be a git repository. */
	systemPromptNote?: string
}

export interface VscodeGitIntegrationOptions {
	cwd?: string
	/** Resolves the Git API adapter, or undefined when the Git extension is unavailable. */
	getGitApi: () => Promise<GitApiAdapter | undefined>
	/** How long to wait for the Git extension's initial scan. */
	readyTimeoutMs?: number
}

export const NO_GIT_REPOSITORY_PROMPT_NOTE = [
	"# Version Control",
	"",
	"The workspace is not inside a git repository (VS Code's Git integration found none). Do not run git commands " +
		"such as git status, git diff, git log, or git blame, and do not rely on git to inspect changes or history: " +
		"they will fail. Read files directly instead. Only use git if the user explicitly asks you to initialize or " +
		"clone a repository.",
].join("\n")

const DEFAULT_READY_TIMEOUT_MS = 3_000
const DEFAULT_LOG_ENTRIES = 20
const MAX_LOG_ENTRIES = 100

/**
 * Builds the git tool for a session, or the "no repository" prompt note.
 * Never throws: any failure leaves the session without git integration.
 */
export async function createVscodeGitIntegration(options: VscodeGitIntegrationOptions): Promise<VscodeGitIntegration> {
	const cwd = options.cwd
	if (!cwd) {
		return { tools: [] }
	}
	try {
		const api = await options.getGitApi()
		if (!api || !(await api.waitUntilReady(options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS))) {
			return { tools: [] }
		}
		const roots = findWorkspaceRepositoryRoots(api, cwd)
		if (roots.length > 0) {
			return { tools: [createGitTool(api, cwd, roots)] }
		}
		// No repository is open for the workspace. Only claim "not a repository" when
		// git itself says so; an unopened repository or an unknown answer gets nothing.
		const root = await api.getRepositoryRoot(cwd)
		return root === null ? { tools: [], systemPromptNote: NO_GIT_REPOSITORY_PROMPT_NOTE } : { tools: [] }
	} catch {
		return { tools: [] }
	}
}

/** The repository containing cwd plus any repositories nested inside cwd. */
function findWorkspaceRepositoryRoots(api: GitApiAdapter, cwd: string): string[] {
	const roots = new Set<string>()
	const containing = api.getRepository(cwd)
	if (containing) {
		roots.add(containing.rootUri.fsPath)
	}
	for (const repository of api.repositories()) {
		if (isInsideDirectory(cwd, repository.rootUri.fsPath)) {
			roots.add(repository.rootUri.fsPath)
		}
	}
	return [...roots].sort()
}

export interface GitToolInput {
	action: GitToolAction
	path?: string
	ref?: string
	base?: string
	staged?: boolean
	max_entries?: number
	author?: string
	grep?: string
}

const GIT_TOOL_INPUT_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: [...GIT_TOOL_ACTIONS],
			description:
				"status: branch, upstream, remotes, and staged/unstaged/untracked/conflicted files. " +
				"diff: unified diff of working tree changes (staged=true for the index; ref to compare against a commit; base+ref for the changes on ref since it diverged from base). " +
				"show: a commit's metadata and changed files (with path: the file's content at that commit). " +
				"log: commit history, optionally for one path, author, or message pattern. " +
				"blame: line-by-line last-change information for a file.",
		},
		path: {
			type: "string",
			description:
				"File path (absolute or relative to the workspace root). Required for blame; narrows diff, show, and log to one file. For status, selects the repository in multi-repository workspaces.",
		},
		ref: {
			type: "string",
			description:
				'Commit, branch, or tag. Required for show. For diff: compare the working tree against it, or the end of a base...ref range. For log: a range such as "main..HEAD".',
		},
		base: { type: "string", description: "diff only: compare ref against its merge base with this branch or commit." },
		staged: { type: "boolean", description: "diff only: show staged (index) changes instead of unstaged ones." },
		max_entries: {
			type: "integer",
			minimum: 1,
			maximum: MAX_LOG_ENTRIES,
			description: `log only: number of commits to return (default ${DEFAULT_LOG_ENTRIES}).`,
		},
		author: { type: "string", description: "log only: filter by author." },
		grep: { type: "string", description: "log only: filter by commit message (case-insensitive regex)." },
	},
	required: ["action"],
	additionalProperties: false,
}

function createGitTool(api: GitApiAdapter, cwd: string, roots: readonly string[]): AgentTool {
	const repositoryNote =
		roots.length === 1
			? `The workspace repository is at ${roots[0]}.`
			: `The workspace contains these repositories: ${roots.join(", ")}. Pass a path inside the one you mean.`
	return createTool<unknown, string>({
		name: GIT_TOOL_NAME,
		description:
			"Read-only access to the workspace's git repository through VS Code's Source Control integration: status, diff, show, log, and blame. " +
			"Use this tool instead of running git status, git diff, git show, git log, or git blame through run_commands. " +
			"It cannot change the repository (no commit, checkout, stage, stash, or push); use run_commands only when the user asks for such changes. " +
			repositoryNote,
		inputSchema: GIT_TOOL_INPUT_SCHEMA,
		timeoutMs: 30_000,
		retryable: false,
		execute: async (input) => {
			const parsed = parseGitToolInput(input)
			try {
				return truncateGitOutput(await runGitAction(api, cwd, parsed))
			} catch (error) {
				// Surface git's stderr instead of the Git extension's generic "Failed to execute git".
				throw new Error(describeGitError(error), { cause: error })
			}
		},
	})
}

function isGitToolAction(value: unknown): value is GitToolAction {
	return GIT_TOOL_ACTIONS.some((action) => action === value)
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key]
	return typeof value === "string" && value.trim() ? value : undefined
}

/** Validates raw model input into GitToolInput; unknown fields are ignored. */
export function parseGitToolInput(input: unknown): GitToolInput {
	const record: Record<string, unknown> =
		typeof input === "string"
			? safeParseObject(input)
			: input && typeof input === "object" && !Array.isArray(input)
				? { ...input }
				: {}
	const action = record.action
	if (!isGitToolAction(action)) {
		throw new Error(`Unknown action "${String(action)}". Use one of: ${GIT_TOOL_ACTIONS.join(", ")}.`)
	}
	const maxEntries = record.max_entries
	return {
		action,
		path: optionalString(record, "path"),
		ref: optionalString(record, "ref"),
		base: optionalString(record, "base"),
		staged: record.staged === true,
		max_entries: typeof maxEntries === "number" && Number.isInteger(maxEntries) ? maxEntries : undefined,
		author: optionalString(record, "author"),
		grep: optionalString(record, "grep"),
	}
}

function safeParseObject(text: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(text)
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...parsed } : {}
	} catch {
		return {}
	}
}

function resolveInputPath(cwd: string, inputPath: string | undefined): string | undefined {
	const trimmed = inputPath?.trim()
	if (!trimmed) {
		return undefined
	}
	return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd, trimmed)
}

function pickRepository(api: GitApiAdapter, cwd: string, target: string | undefined): GitRepositoryLike {
	const repository = api.getRepository(target ?? cwd)
	if (repository) {
		return repository
	}
	if (!target) {
		const roots = findWorkspaceRepositoryRoots(api, cwd)
		const only = roots.length === 1 ? api.getRepository(roots[0]) : undefined
		if (only) {
			return only
		}
		if (roots.length > 1) {
			throw new Error(`The workspace contains several repositories (${roots.join(", ")}). Pass a path inside one of them.`)
		}
	}
	throw new Error(`${target ?? cwd} is not inside a git repository open in VS Code.`)
}

function requirePath(action: GitToolAction, target: string | undefined): string {
	if (!target) {
		throw new Error(`The ${action} action requires a path.`)
	}
	return target
}

function requireRef(action: GitToolAction, ref: string | undefined): string {
	const trimmed = ref?.trim()
	if (!trimmed) {
		throw new Error(`The ${action} action requires a ref.`)
	}
	// Refs reach git as positional arguments; never let one be parsed as an option.
	if (trimmed.startsWith("-")) {
		throw new Error(`Invalid ref "${trimmed}".`)
	}
	return trimmed
}

async function runGitAction(api: GitApiAdapter, cwd: string, input: GitToolInput): Promise<string> {
	const requestedTarget = resolveInputPath(cwd, input.path)
	const repository = pickRepository(api, cwd, requestedTarget)
	const root = repository.rootUri.fsPath
	// The Git extension converts paths to repository-relative ones, so the root itself
	// becomes an empty pathspec that git rejects ("Failed to execute git"). A path at the
	// root means "the whole repository": use the unscoped calls instead.
	const target = requestedTarget && path.relative(root, requestedTarget) !== "" ? requestedTarget : undefined
	const relativeTarget = target ? toRepoRelative(root, target) : undefined
	switch (input.action) {
		case "status":
			return formatStatus(repository)
		case "diff":
			return runDiff(repository, input, target, relativeTarget)
		case "show":
			return runShow(repository, input, target, relativeTarget)
		case "log":
			return runLog(repository, input, target, relativeTarget)
		case "blame": {
			const file = requirePath("blame", target)
			const blame = await repository.blame(file)
			return blame.trim() ? blame : `No blame information for ${relativeTarget}.`
		}
	}
}

async function formatStatus(repository: GitRepositoryLike): Promise<string> {
	await repository.status()
	const { state } = repository
	const root = repository.rootUri.fsPath
	const head = state.HEAD
	const lines = [`repository: ${root}`]
	if (head?.name) {
		lines.push(`branch: ${head.name}${head.commit ? ` (${head.commit.slice(0, 12)})` : ""}`)
	} else if (head?.commit) {
		lines.push(`HEAD detached at ${head.commit.slice(0, 12)}`)
	} else {
		lines.push("branch: (no commits yet)")
	}
	if (head?.upstream) {
		lines.push(
			`upstream: ${head.upstream.remote}/${head.upstream.name} (ahead ${head.ahead ?? 0}, behind ${head.behind ?? 0})`,
		)
	}
	if (state.remotes.length > 0) {
		lines.push(
			`remotes: ${state.remotes.map((remote) => `${remote.name} ${remote.fetchUrl ?? remote.pushUrl ?? ""}`.trim()).join(", ")}`,
		)
	}
	const sections = [
		formatChanges(root, "Merge conflicts", state.mergeChanges),
		formatChanges(root, "Staged changes", state.indexChanges),
		formatChanges(root, "Unstaged changes", state.workingTreeChanges),
		formatChanges(root, "Untracked files", state.untrackedChanges ?? []),
	].filter((section): section is string => section !== undefined)
	lines.push("", sections.length > 0 ? sections.join("\n\n") : "Working tree clean.")
	return lines.join("\n")
}

function formatDiffOutput(result: string | readonly GitChangeLike[], root: string, title: string): string {
	if (typeof result === "string") {
		return result.trim() ? result : `No differences (${title}).`
	}
	// Non-string results only come from ref comparisons (diffWith/diffBetween), never status.
	return formatChanges(root, title, result, true) ?? `No differences (${title}).`
}

async function runDiff(
	repository: GitRepositoryLike,
	input: GitToolInput,
	target: string | undefined,
	relativeTarget: string | undefined,
): Promise<string> {
	const root = repository.rootUri.fsPath
	const scope = relativeTarget ? ` for ${relativeTarget}` : ""
	if (input.base) {
		const base = requireRef("diff", input.base)
		const ref = input.ref ? requireRef("diff", input.ref) : "HEAD"
		const result = target ? await repository.diffBetween(base, ref, target) : await repository.diffBetween(base, ref)
		return formatDiffOutput(result, root, `changes on ${ref} since it diverged from ${base}${scope}`)
	}
	if (input.ref) {
		const ref = requireRef("diff", input.ref)
		const result = target ? await repository.diffWith(ref, target) : await repository.diffWith(ref)
		return formatDiffOutput(result, root, `working tree vs ${ref}${scope}`)
	}
	if (target) {
		const result = input.staged ? await repository.diffIndexWithHEAD(target) : await repository.diffWithHEAD(target)
		return formatDiffOutput(result, root, `${input.staged ? "staged" : "unstaged"} changes${scope}`)
	}
	return formatDiffOutput(
		await repository.diff(input.staged === true),
		root,
		input.staged ? "staged changes" : "unstaged changes",
	)
}

async function runShow(
	repository: GitRepositoryLike,
	input: GitToolInput,
	target: string | undefined,
	relativeTarget: string | undefined,
): Promise<string> {
	const ref = requireRef("show", input.ref)
	if (target) {
		const content = await repository.show(ref, target)
		return `${relativeTarget} at ${ref}:\n${content}`
	}
	const commit = await repository.getCommit(ref)
	const parent = commit.parents[0]
	const changes = parent ? await repository.diffBetween(parent, commit.hash) : []
	const changeList = formatDiffOutput(changes, repository.rootUri.fsPath, "changed files")
	return [
		formatCommitHeader(commit),
		"",
		parent ? changeList : "Root commit.",
		"",
		"Pass path to see a file's content at this commit, or use diff with base and ref for a file's patch.",
	].join("\n")
}

async function runLog(
	repository: GitRepositoryLike,
	input: GitToolInput,
	target: string | undefined,
	relativeTarget: string | undefined,
): Promise<string> {
	const requested =
		typeof input.max_entries === "number" && Number.isInteger(input.max_entries) ? input.max_entries : DEFAULT_LOG_ENTRIES
	const maxEntries = Math.min(Math.max(requested, 1), MAX_LOG_ENTRIES)
	const range = input.ref ? requireRef("log", input.ref) : undefined
	const commits = await repository.log({
		maxEntries,
		...(range ? { range } : {}),
		...(target ? { path: target } : {}),
		...(input.author?.trim() ? { author: input.author.trim() } : {}),
		...(input.grep?.trim() ? { grep: input.grep.trim() } : {}),
	})
	if (commits.length === 0) {
		return `No commits found${relativeTarget ? ` for ${relativeTarget}` : ""}.`
	}
	// A range ignores maxEntries in the Git extension; cap the output ourselves.
	const shown = commits.slice(0, maxEntries)
	const more = commits.length > shown.length ? `\n(${commits.length - shown.length} more commits not shown)` : ""
	return shown.map(formatCommitLine).join("\n") + more
}
