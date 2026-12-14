import type { AgentTool } from "@cline/shared"
import * as path from "path"
import { describe, expect, it, vi } from "vitest"
import { describeGitError, gitStatusName, MAX_GIT_ERROR_DETAIL_CHARS, truncateGitOutput } from "./vscode-git-format"
import {
	createVscodeGitIntegration,
	GIT_TOOL_NAME,
	type GitApiAdapter,
	type GitRepositoryLike,
	NO_GIT_REPOSITORY_PROMPT_NOTE,
} from "./vscode-git-tool"

const ROOT = path.resolve("/work/repo")
const uri = (...segments: string[]) => ({ fsPath: path.join(ROOT, ...segments) })
const context = { agentId: "agent", iteration: 1 }

function makeRepository(overrides: Partial<GitRepositoryLike> = {}): GitRepositoryLike {
	return {
		rootUri: { fsPath: ROOT },
		state: {
			HEAD: { name: "main", commit: "0123456789abcdef", upstream: { remote: "origin", name: "main" }, ahead: 1, behind: 0 },
			remotes: [{ name: "origin", fetchUrl: "https://example.com/repo.git" }],
			mergeChanges: [],
			indexChanges: [{ uri: uri("src", "a.ts"), originalUri: uri("src", "a.ts"), status: 1 }],
			workingTreeChanges: [{ uri: uri("src", "b.ts"), originalUri: uri("src", "b.ts"), status: 5 }],
			untrackedChanges: [{ uri: uri("notes.md"), originalUri: uri("notes.md"), status: 7 }],
		},
		status: vi.fn(async () => {}),
		diff: vi.fn(async (cached?: boolean) => (cached ? "staged diff" : "unstaged diff")),
		diffWithHEAD: vi.fn(async (file: string) => `diff ${file}`),
		diffIndexWithHEAD: vi.fn(async (file: string) => `staged ${file}`),
		diffWith: vi.fn(async () => "diff with ref"),
		diffBetween: vi.fn(async () => [{ uri: uri("src", "c.ts"), originalUri: uri("src", "c.ts"), status: 5 }]),
		show: vi.fn(async () => "file content"),
		getCommit: vi.fn(async (ref: string) => ({
			hash: `${ref}-full-hash`,
			message: "feat: add thing\n\nbody",
			parents: ["parent-hash"],
			authorName: "Ada",
			authorEmail: "ada@example.com",
			authorDate: new Date("2026-01-02T03:04:05Z"),
		})),
		log: vi.fn(async () => [
			{
				hash: "aaaaaaaaaaaaaaaa",
				message: "first line\nmore",
				parents: [],
				authorName: "Ada",
				authorDate: new Date("2026-01-02T00:00:00Z"),
			},
		]),
		blame: vi.fn(async () => "^abc123 (Ada 2026-01-02 1) line"),
		...overrides,
	}
}

function makeApi(repositories: GitRepositoryLike[], overrides: Partial<GitApiAdapter> = {}): GitApiAdapter {
	return {
		waitUntilReady: vi.fn(async () => true),
		repositories: () => repositories,
		getRepository: (fsPath) =>
			repositories.find((repo) => {
				const relative = path.relative(repo.rootUri.fsPath, fsPath)
				return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
			}),
		getRepositoryRoot: vi.fn(async () => null),
		...overrides,
	}
}

async function gitTool(repository = makeRepository(), cwd = ROOT): Promise<AgentTool> {
	const { tools } = await createVscodeGitIntegration({ cwd, getGitApi: async () => makeApi([repository]) })
	expect(tools).toHaveLength(1)
	return tools[0]
}

const run = (tool: AgentTool, input: Record<string, unknown>) => tool.execute(input, context) as Promise<string>

describe("createVscodeGitIntegration", () => {
	it("adds the git tool when the workspace is a repository", async () => {
		const tool = await gitTool()
		expect(tool.name).toBe(GIT_TOOL_NAME)
		expect(tool.description).toContain(ROOT)
	})

	it("adds no tool and a do-not-use-git note when git reports no repository", async () => {
		const result = await createVscodeGitIntegration({ cwd: ROOT, getGitApi: async () => makeApi([]) })
		expect(result).toEqual({ tools: [], systemPromptNote: NO_GIT_REPOSITORY_PROMPT_NOTE })
	})

	it("adds nothing when the repository root is unknown", async () => {
		const api = makeApi([], { getRepositoryRoot: vi.fn(async () => undefined) })
		expect(await createVscodeGitIntegration({ cwd: ROOT, getGitApi: async () => api })).toEqual({ tools: [] })
	})

	it("adds nothing when the repository exists but is not open in VS Code", async () => {
		const api = makeApi([], { getRepositoryRoot: vi.fn(async () => ROOT) })
		expect(await createVscodeGitIntegration({ cwd: ROOT, getGitApi: async () => api })).toEqual({ tools: [] })
	})

	it("adds nothing when the Git extension is unavailable, not ready, or throws", async () => {
		expect(await createVscodeGitIntegration({ cwd: ROOT, getGitApi: async () => undefined })).toEqual({ tools: [] })
		const notReady = makeApi([makeRepository()], { waitUntilReady: vi.fn(async () => false) })
		expect(await createVscodeGitIntegration({ cwd: ROOT, getGitApi: async () => notReady })).toEqual({ tools: [] })
		const failing = async (): Promise<GitApiAdapter> => {
			throw new Error("boom")
		}
		expect(await createVscodeGitIntegration({ cwd: ROOT, getGitApi: failing })).toEqual({ tools: [] })
	})

	it("finds repositories nested inside the workspace", async () => {
		const nested = makeRepository({ rootUri: { fsPath: path.join(ROOT, "packages", "lib") } })
		const api = makeApi([nested])
		const { tools } = await createVscodeGitIntegration({ cwd: ROOT, getGitApi: async () => api })
		expect(tools).toHaveLength(1)
	})
})

describe("git tool actions", () => {
	it("status refreshes state and lists branch, remotes, and changes", async () => {
		const repository = makeRepository()
		const output = await run(await gitTool(repository), { action: "status" })
		expect(repository.status).toHaveBeenCalled()
		expect(output).toContain("branch: main (0123456789ab)")
		expect(output).toContain("upstream: origin/main (ahead 1, behind 0)")
		expect(output).toContain("Staged changes (1):\n  index added: src/a.ts")
		expect(output).toContain("Unstaged changes (1):\n  modified: src/b.ts")
		expect(output).toContain("Untracked files (1):\n  untracked: notes.md")
	})

	it("diff without a path returns the whole unstaged or staged diff", async () => {
		const tool = await gitTool()
		expect(await run(tool, { action: "diff" })).toBe("unstaged diff")
		expect(await run(tool, { action: "diff", staged: true })).toBe("staged diff")
	})

	it("diff resolves relative paths against the workspace root", async () => {
		const repository = makeRepository()
		const tool = await gitTool(repository)
		expect(await run(tool, { action: "diff", path: "src/b.ts" })).toBe(`diff ${path.join(ROOT, "src", "b.ts")}`)
		await run(tool, { action: "diff", path: "src/a.ts", staged: true })
		expect(repository.diffIndexWithHEAD).toHaveBeenCalledWith(path.join(ROOT, "src", "a.ts"))
	})

	it("diff scopes to a directory inside the repository", async () => {
		const repository = makeRepository()
		const tool = await gitTool(repository)
		const dir = path.join(ROOT, "src")
		expect(await run(tool, { action: "diff", path: "src" })).toBe(`diff ${dir}`)
		await run(tool, { action: "diff", path: "src", staged: true })
		expect(repository.diffIndexWithHEAD).toHaveBeenCalledWith(dir)
		await run(tool, { action: "diff", path: "src", ref: "HEAD~1" })
		expect(repository.diffWith).toHaveBeenCalledWith("HEAD~1", dir)
	})

	it("diff on the repository root uses the unscoped calls instead of an empty pathspec", async () => {
		const repository = makeRepository()
		const tool = await gitTool(repository)
		for (const rootPath of [ROOT, ".", "./", `${ROOT}${path.sep}`]) {
			expect(await run(tool, { action: "diff", path: rootPath })).toBe("unstaged diff")
			expect(await run(tool, { action: "diff", path: rootPath, staged: true })).toBe("staged diff")
		}
		await run(tool, { action: "diff", path: ".", ref: "HEAD~1" })
		expect(repository.diffWith).toHaveBeenCalledWith("HEAD~1")
		await run(tool, { action: "diff", path: ".", base: "main", ref: "feature" })
		expect(repository.diffBetween).toHaveBeenCalledWith("main", "feature")
		expect(repository.diffWithHEAD).not.toHaveBeenCalled()
		expect(repository.diffIndexWithHEAD).not.toHaveBeenCalled()
	})

	it("log on the repository root is not narrowed to a path", async () => {
		const repository = makeRepository()
		await run(await gitTool(repository), { action: "log", path: "." })
		expect(repository.log).toHaveBeenCalledWith({ maxEntries: 20 })
	})

	it("diff with base compares the merge-base range", async () => {
		const repository = makeRepository()
		const output = await run(await gitTool(repository), { action: "diff", base: "main", ref: "feature" })
		expect(repository.diffBetween).toHaveBeenCalledWith("main", "feature")
		expect(output).toContain("modified: src/c.ts")
	})

	it("reports when a diff is empty", async () => {
		const repository = makeRepository({ diff: vi.fn(async () => "") })
		expect(await run(await gitTool(repository), { action: "diff" })).toBe("No differences (unstaged changes).")
	})

	it("show without a path returns the commit header and changed files", async () => {
		const repository = makeRepository()
		const output = await run(await gitTool(repository), { action: "show", ref: "abc" })
		expect(output).toContain("commit abc-full-hash")
		expect(output).toContain("author: Ada <ada@example.com>")
		expect(output).toContain("feat: add thing")
		expect(repository.diffBetween).toHaveBeenCalledWith("parent-hash", "abc-full-hash")
	})

	it("show with a path returns the file at that ref", async () => {
		const output = await run(await gitTool(), { action: "show", ref: "HEAD~1", path: "src/a.ts" })
		expect(output).toBe("src/a.ts at HEAD~1:\nfile content")
	})

	it("log clamps max_entries and formats one line per commit", async () => {
		const repository = makeRepository()
		const output = await run(await gitTool(repository), { action: "log", max_entries: 500, path: "src/a.ts" })
		expect(repository.log).toHaveBeenCalledWith({ maxEntries: 100, path: path.join(ROOT, "src", "a.ts") })
		expect(output).toBe("aaaaaaaaaaaa 2026-01-02 Ada: first line")
	})

	it("blame requires a path", async () => {
		const tool = await gitTool()
		await expect(run(tool, { action: "blame" })).rejects.toThrow("requires a path")
		expect(await run(tool, { action: "blame", path: "src/a.ts" })).toContain("^abc123")
	})

	it("rejects refs that look like options and unknown actions", async () => {
		const tool = await gitTool()
		await expect(run(tool, { action: "show", ref: "--output=/tmp/x" })).rejects.toThrow("Invalid ref")
		await expect(run(tool, { action: "commit" })).rejects.toThrow("Unknown action")
	})

	it("surfaces git's stderr instead of the Git extension's generic error", async () => {
		const gitError = Object.assign(new Error("Failed to execute git"), {
			stderr: "fatal: bad revision 'nope'\n",
			exitCode: 128,
			gitErrorCode: "BadRevision",
		})
		const repository = makeRepository({ diffWith: vi.fn(async () => Promise.reject(gitError)) })
		const result = run(await gitTool(repository), { action: "diff", ref: "nope" })
		await expect(result).rejects.toThrow("Failed to execute git (exit code 128, BadRevision):\nfatal: bad revision 'nope'")
		await expect(result).rejects.toHaveProperty("cause", gitError)
	})

	it("reads GitError fields even when the error does not extend Error", async () => {
		const gitError = { message: "Failed to execute git", stderr: "fatal: not a tree object" }
		const repository = makeRepository({ getCommit: vi.fn(async () => Promise.reject(gitError)) })
		await expect(run(await gitTool(repository), { action: "show", ref: "abc" })).rejects.toThrow(
			"Failed to execute git:\nfatal: not a tree object",
		)
	})

	it("keeps errors without git details unchanged", async () => {
		const repository = makeRepository({ diff: vi.fn(async () => Promise.reject(new Error("boom"))) })
		await expect(run(await gitTool(repository), { action: "diff" })).rejects.toThrow(/^boom$/)
	})

	it("rejects paths outside any open repository", async () => {
		await expect(run(await gitTool(), { action: "blame", path: path.resolve("/elsewhere/file.ts") })).rejects.toThrow(
			"not inside a git repository",
		)
	})
})

describe("git output helpers", () => {
	it("names statuses in the Git extension's enum order", () => {
		expect(gitStatusName(0)).toBe("index modified")
		expect(gitStatusName(18)).toBe("both modified")
		expect(gitStatusName(99)).toBe("unknown (99)")
	})

	it("drops the staged-only 'index' prefix for ref comparisons", () => {
		expect(gitStatusName(1)).toBe("index added")
		expect(gitStatusName(1, true)).toBe("added")
		expect(gitStatusName(3, true)).toBe("renamed")
		expect(gitStatusName(5, true)).toBe("modified")
	})

	it("describes git errors with exit code, error code, and clipped stderr", () => {
		expect(describeGitError(Object.assign(new Error("Failed to execute git"), { exitCode: 1 }))).toBe(
			"Failed to execute git (exit code 1)",
		)
		const long = describeGitError(Object.assign(new Error("Failed to execute git"), { stderr: "e".repeat(5_000) }))
		expect(long).toContain("[... truncated]")
		expect(long.length).toBeLessThan(MAX_GIT_ERROR_DETAIL_CHARS + 100)
		expect(describeGitError("plain string")).toBe("plain string")
	})

	it("middle-truncates oversized output with recovery guidance", () => {
		const output = truncateGitOutput("x".repeat(200), 100)
		expect(output).toContain("output truncated: 200 chars total")
		expect(output.length).toBeLessThan(300)
		expect(truncateGitOutput("short", 100)).toBe("short")
	})
})
