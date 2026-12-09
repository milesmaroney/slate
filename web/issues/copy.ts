import { branchName, formatIssueId } from '../../shared/ids';
import { issueRef } from '../../shared/queries';
import type { IssueRow, ProjectRow } from '../../shared/schema';
import { messageOf, toast } from '../ui/toast';

/** Writes `text` to the clipboard and says so; a refusal (no permission, insecure context) becomes a toast too. */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied', { key: 'copied' });
  } catch (e) {
    toast(`Could not copy: ${messageOf(e)}`, { key: 'copied' });
  }
}

/**
 * What the issue's copy actions write. An issue created offline has no number until the server assigns one: until
 * then `id` and `branch` are null (their menu items are disabled), and `link` uses the issue's UUID, which resolves.
 */
export function copyValues(project: ProjectRow, issue: IssueRow, slug: string) {
  return {
    id: issue.number === null ? null : formatIssueId(project.key, issue.number),
    branch: issue.number === null ? null : branchName(project.key, issue.number, issue.title),
    link: `${location.origin}/w/${encodeURIComponent(slug)}/i/${encodeURIComponent(issueRef(project, issue))}`,
  };
}
