/**
 * Locally rebuilt release + taskgroups packages must never install official binaries:
 * an official update would overwrite the task-group API patch.
 */
export function isTaskGroupsPatchedLocalVersion(version: string): boolean {
  return version.includes('-local.') || /(?:^|[-.])taskgroups(?:[-.]|$)/.test(version)
}
