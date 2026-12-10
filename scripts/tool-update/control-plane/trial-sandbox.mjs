import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { scanCredentialResidue } from "./containment.mjs";
import { inspectLocalPath } from "./principals.mjs";

const scanUncertain = {
	cleanup_certain: false,
	files_scanned: 0,
	matched_hash_count: 0,
	reason: "scan_incomplete_unreadable",
};

export function checkSyntheticWorkspace(path) {
	const tail = relative(realpathSync(tmpdir()), path);
	if (
		!tail || tail === ".." || tail.startsWith(`..${sep}`) ||
		isAbsolute(tail)
	) {
		throw new Error("invalid_synthetic_trial_workspace");
	}
	const stat = inspectLocalPath(path, "directory");
	if (stat.uid !== process.getuid() || stat.mode & 0o022) {
		throw new Error("invalid_synthetic_trial_workspace");
	}
	return path;
}

export function createTrialSandbox(workspace, lane) {
	checkSyntheticWorkspace(workspace);
	const root = mkdtempSync(join(workspace, "scenario-"));
	try {
		const dirs = Object.fromEntries(
			["home", "run", "tmp", "config", "hooks"].map((key) => {
				const path = join(root, key);
				mkdirSync(path, { mode: 0o700 });
				return [key, path];
			}),
		);
		const configName = lane === "codex"
			? "CODEX_HOME"
			: "CLAUDE_CONFIG_DIR";
		return {
			root,
			cwd: dirs.run,
			env: {
				HOME: dirs.home,
				TMPDIR: dirs.tmp,
				[configName]: dirs.config,
			},
			roots: [root, ...Object.values(dirs)],
			inode: lstatSync(root),
		};
	} catch {
		rmSync(root, { recursive: true, force: true });
		throw new Error("trial_sandbox_setup_failed");
	}
}

function cleanSandbox(sandbox) {
	try {
		const actual = inspectLocalPath(sandbox.root, "directory");
		if (
			actual.ino !== sandbox.inode.ino || actual.dev !== sandbox.inode.dev
		) return false;
		rmSync(sandbox.root, { recursive: true });
		return lstatSync(sandbox.root, { throwIfNoEntry: false }) === undefined;
	} catch {
		return false;
	}
}

export function finishTrialSandbox(
	sandbox,
	{ teardownVerified, proxyClosed, keyHash },
) {
	if (!teardownVerified || !proxyClosed) {
		return { local_roots_cleaned: false, residue_scan: scanUncertain };
	}
	if (!sandbox) {
		return { local_roots_cleaned: false, residue_scan: scanUncertain };
	}
	const residue_scan = scanCredentialResidue({
		roots: sandbox.roots,
		releasedKeyHashes: [keyHash],
	});
	return { local_roots_cleaned: cleanSandbox(sandbox), residue_scan };
}
