import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DispatchBase } from "./workspaceService";

/**
 * Git's last answer to where a repository's default branch stands, given
 * again without starting git while the files git answers from are unchanged.
 * Only the look for a moved branch takes it, which runs every minute for
 * every registered repository and takes git several starts; a read that
 * something is decided on asks git.
 *
 * Git stays the only reader of those files: here they are only compared, so
 * any change to one, even one that moves nothing, asks git. No answer is kept
 * while this computer's branch is ahead of origin's: configuration says then
 * which of the two counts, and it may lie in any file, such as one the
 * repository's includes. Only a look can miss that such a file no longer
 * names origin at all, and only until the branch moves or is fetched.
 */
export class UnmovedBranches {
  private readonly answers = new Map<string, { sha: string; ref: string; files?: string }>();

  /** The commit, and whether it stayed: nothing git answers from changed since the last look. */
  async defaultCommit(
    repoDir: string,
    ask: () => Promise<DispatchBase>,
  ): Promise<{ sha: string; stayed: boolean }> {
    const last = this.answers.get(repoDir);
    // Read before git is asked: a branch that moves meanwhile then differs
    // from what is kept here, and the next look asks again.
    const files = last && (await filesBehind(repoDir, last.ref));
    if (last?.files !== undefined && last.files === files) return { sha: last.sha, stayed: true };
    const { sha, ref, ahead } = await ask();
    const known = files !== undefined && last?.ref === ref && !ahead;
    this.answers.set(repoDir, { sha, ref, ...(known ? { files } : {}) });
    return { sha, stayed: false };
  }

  forget(repoDir: string): void {
    this.answers.delete(repoDir);
  }
}

/**
 * The state of each file that decides the default branch and its commit,
 * given the ref that answered last; undefined where they are not all known,
 * which leaves every look to git: a commit read from HEAD itself may follow
 * any branch, a ref may stand for another one, and a linked working copy
 * keeps its files elsewhere.
 */
async function filesBehind(repoDir: string, ref: string): Promise<string | undefined> {
  const gitDir = join(repoDir, ".git");
  const own = await stat(gitDir).catch(() => undefined);
  if (ref === "HEAD" || !own?.isDirectory()) return undefined;
  const replaced = [
    ...["HEAD", "config", "config.worktree", "packed-refs", "reftable/tables.list"],
    // What a commit's history is, which says whether a branch is ahead.
    ...["shallow", "info/grafts", "refs/replace"],
  ];
  const states = replaced.map(async (name) => {
    const file = await stat(join(gitDir, name), { bigint: true }).catch(() => undefined);
    // Git replaces each of these files whole, which gives it a new inode, and
    // a file replaced in a folder changes the folder's times.
    return file ? [file.ino, file.size, file.mtimeNs, file.ctimeNs].join(" ") : "none";
  });
  const read = (name: string) => readFile(join(gitDir, name), "utf8").catch(() => "none");
  // The ref is `origin/<branch>`, or a branch of this computer by its own name.
  const branches = new Set(["main", "master", ref, ref.replace(/^origin\//, "")]);
  const refs = await Promise.all(
    [...branches].flatMap((name) => [
      read(`refs/heads/${name}`),
      read(`refs/remotes/origin/${name}`),
    ]),
  );
  if (refs.some((text) => text.startsWith("ref:"))) return undefined;
  const named = await read("refs/remotes/origin/HEAD");
  return [...(await Promise.all(states)), named, ...refs].join("\n");
}
