import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface ProjectContext {
  project: string;
  rootDir: string;
  gitBranch: string | null;
  gitCommit: string | null;
  gitDirty: boolean;
}

const GIT_TIMEOUT_MS = 500;

function runGit(args: string[], cwd: string): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function resolveFallbackRoot(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveProjectName(rootDir: string, explicitProject?: string): string {
  const trimmed = explicitProject?.trim();
  if (trimmed) return trimmed;
  return path.basename(rootDir) || 'default';
}

/**
 * Detects git repository metadata and project name for `cwd`, falling back
 * gracefully when `cwd` is outside a git repository or git is unavailable.
 */
export function detectProjectContext(
  cwd: string,
  explicitProject?: string,
): ProjectContext {
  const topLevelRaw = runGit(['rev-parse', '--show-toplevel'], cwd);
  const topLevel = topLevelRaw?.trim();

  if (!topLevel) {
    const rootDir = resolveFallbackRoot(cwd);
    return {
      project: resolveProjectName(rootDir, explicitProject),
      rootDir,
      gitBranch: null,
      gitCommit: null,
      gitDirty: false,
    };
  }

  const branchRaw = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  const commitRaw = runGit(['rev-parse', '--short', 'HEAD'], cwd);
  const statusRaw = runGit(['status', '--porcelain'], cwd);

  const gitBranch = branchRaw?.trim() || null;
  const gitCommit = commitRaw?.trim() || null;
  const gitDirty = statusRaw !== null && statusRaw.trim().length > 0;

  return {
    project: resolveProjectName(topLevel, explicitProject),
    rootDir: topLevel,
    gitBranch,
    gitCommit,
    gitDirty,
  };
}
