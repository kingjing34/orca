import { describe, expect, it } from 'vitest'
import { isTaskGroupsPatchedLocalVersion } from './taskgroups-patcher-update-guard'

describe('isTaskGroupsPatchedLocalVersion', () => {
  it('disables official updates for local and taskgroups patched builds', () => {
    expect(isTaskGroupsPatchedLocalVersion('1.4.314-local.1797600000000.ee905c276ffd')).toBe(true)
    expect(isTaskGroupsPatchedLocalVersion('1.4.314-taskgroups.1')).toBe(true)
    expect(isTaskGroupsPatchedLocalVersion('1.4.314-local.123')).toBe(true)
  })

  it('does not disable updates for official release versions', () => {
    expect(isTaskGroupsPatchedLocalVersion('1.4.314')).toBe(false)
    expect(isTaskGroupsPatchedLocalVersion('1.4.315-beta.1')).toBe(false)
    expect(isTaskGroupsPatchedLocalVersion('1.4.314-not-taskgroupsx')).toBe(false)
  })
})
