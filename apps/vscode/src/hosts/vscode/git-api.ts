/**
 * Adapter from VS Code's built-in Git extension (vscode.git, API v1) to the
 * read-only GitApiAdapter used by the `git` tool (src/sdk/vscode-git-tool.ts).
 */
import * as vscode from "vscode"
import type { GitApiAdapter, GitRepositoryLike } from "@/sdk/vscode-git-tool"
import { Logger } from "@/shared/services/Logger"

type GitApiState = "uninitialized" | "initialized"

/** Read-only subset of the vscode.git API v1 (see git.d.ts in the VS Code repo). */
interface VscodeGitRepository extends GitRepositoryLike {
	readonly rootUri: vscode.Uri
}

interface VscodeGitApi {
	readonly state: GitApiState
	readonly onDidChangeState: vscode.Event<GitApiState>
	readonly repositories: VscodeGitRepository[]
	getRepository(uri: vscode.Uri): VscodeGitRepository | null
	getRepositoryRoot(uri: vscode.Uri): Promise<vscode.Uri | null>
}

interface VscodeGitExtensionExports {
	readonly enabled: boolean
	getAPI(version: 1): VscodeGitApi
}

/** Resolves the Git extension API, or undefined when it is missing or disabled. */
export async function getVscodeGitApiAdapter(): Promise<GitApiAdapter | undefined> {
	try {
		const extension = vscode.extensions.getExtension<VscodeGitExtensionExports>("vscode.git")
		if (!extension) {
			return undefined
		}
		const exports = extension.isActive ? extension.exports : await extension.activate()
		if (!exports?.enabled) {
			return undefined
		}
		return createAdapter(exports.getAPI(1))
	} catch (error) {
		Logger.warn(`[GitApi] Git extension unavailable: ${error instanceof Error ? error.message : String(error)}`)
		return undefined
	}
}

function createAdapter(api: VscodeGitApi): GitApiAdapter {
	return {
		waitUntilReady: (timeoutMs) => waitForInitialized(api, timeoutMs),
		repositories: () => api.repositories,
		getRepository: (fsPath) => api.getRepository(vscode.Uri.file(fsPath)) ?? undefined,
		getRepositoryRoot: async (fsPath) => {
			try {
				const root = await api.getRepositoryRoot(vscode.Uri.file(fsPath))
				return root ? root.fsPath : null
			} catch {
				return undefined
			}
		},
	}
}

function waitForInitialized(api: VscodeGitApi, timeoutMs: number): Promise<boolean> {
	if (api.state === "initialized") {
		return Promise.resolve(true)
	}
	return new Promise((resolve) => {
		let subscription: vscode.Disposable | undefined
		const timer = setTimeout(() => {
			subscription?.dispose()
			resolve(false)
		}, timeoutMs)
		subscription = api.onDidChangeState((state) => {
			if (state === "initialized") {
				clearTimeout(timer)
				subscription?.dispose()
				resolve(true)
			}
		})
	})
}
