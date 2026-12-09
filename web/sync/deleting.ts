/**
 * Workspaces this tab is deleting. Deleting closes every socket with 4403, this tab's included, before the request
 * answers; the layout stays quiet for these ids because the delete flow says what happened itself.
 */
const deleting = new Set<string>();

export const markDeleting = (workspaceId: string): void => void deleting.add(workspaceId);
export const unmarkDeleting = (workspaceId: string): void => void deleting.delete(workspaceId);
export const isDeleting = (workspaceId: string): boolean => deleting.has(workspaceId);
