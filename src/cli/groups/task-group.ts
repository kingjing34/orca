import { randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { BotGroup, BotGroupMessage } from '../../shared/bots/bot-group'
import type { BotGroupTranscript } from '../../shared/bots/bot-group-transcript'
import {
  TaskGroupArchiveManifest,
  TaskGroupRead,
  TaskGroupSend,
  taskGroupCanonicalJson,
  type TaskGroupCreateResult,
  type TaskGroupDeleteResult,
  type TaskGroupExportPayload
} from '../../shared/bots/task-group-api'
import { rejectRemoteSelectionFlags } from '../dispatch/remote-selection-flag-rejection'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import {
  formatTaskGroupList,
  formatTaskGroupSend,
  formatTaskGroupTranscript
} from './task-group-format'
import {
  buildCreateParams,
  MAX_TEXT_FILE_BYTES,
  parseInput,
  positiveIntegerFlag,
  readLocalFile,
  requireAbsent,
  requireStringFlag,
  sha256Hex,
  stringFlag,
  TASK_GROUP_SCOPE
} from './task-group-input'

function createResultText(result: TaskGroupCreateResult): string {
  const group = result.group
  const task = group.task
  const verb = result.created ? 'Created' : 'Already exists — returned existing'
  return `${verb} task group ${group.id} ${JSON.stringify(group.name)} for task ${task?.taskId ?? '(unknown)'} (revision ${group.revision}, default responder ${group.replyMode.kind === 'bot' ? group.replyMode.botId : group.replyMode.kind}).\nFirst post: orca group send --group ${group.id} --revision ${group.revision} --message-id <uuid> --text-file <task-card-message.md>`
}

export const TASK_GROUP_HANDLERS: Record<string, CommandHandler> = {
  'group create': async (ctx) => {
    rejectRemoteSelectionFlags(ctx.flags, TASK_GROUP_SCOPE)
    const params = await buildCreateParams(ctx, requireStringFlag(ctx, 'request'))
    const response = await ctx.client.call<TaskGroupCreateResult>('bots.taskGroups.create', params)
    printResult(response, ctx.json, createResultText)
  },

  'group list': async (ctx) => {
    rejectRemoteSelectionFlags(ctx.flags, TASK_GROUP_SCOPE)
    const response = await ctx.client.call<{ groups: BotGroup[] }>('bots.taskGroups.list')
    printResult(response, ctx.json, (value) => formatTaskGroupList(value.groups))
  },

  'group show': async (ctx) => {
    rejectRemoteSelectionFlags(ctx.flags, TASK_GROUP_SCOPE)
    const beforeSequence = positiveIntegerFlag(ctx, 'before')
    const params = parseInput(
      TaskGroupRead,
      {
        groupId: requireStringFlag(ctx, 'group'),
        ...(stringFlag(ctx, 'thread') ? { threadId: stringFlag(ctx, 'thread') } : {}),
        ...(beforeSequence !== undefined ? { beforeSequence } : {}),
        ...(ctx.flags.has('include-replies') ? { includeReplies: true } : {})
      },
      'group show'
    )
    const response = await ctx.client.call<BotGroupTranscript>('bots.taskGroups.read', params)
    printResult(response, ctx.json, formatTaskGroupTranscript)
  },

  'group send': async (ctx) => {
    rejectRemoteSelectionFlags(ctx.flags, TASK_GROUP_SCOPE)
    const inlineText = stringFlag(ctx, 'text')
    const textFile = stringFlag(ctx, 'text-file')
    if (inlineText && textFile) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Use either --text or --text-file, not both.'
      )
    }
    let text = inlineText
    if (!text && textFile) {
      const path = resolve(ctx.cwd, textFile)
      text = (await readLocalFile(path, 'message text file', MAX_TEXT_FILE_BYTES)).toString('utf8')
    }
    if (!text?.trim()) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Message text is required (--text or --text-file).'
      )
    }
    const followUps = stringFlag(ctx, 'follow-ups')
    if (followUps && followUps !== 'steer' && followUps !== 'queue') {
      throw new RuntimeClientError('invalid_argument', '--follow-ups takes steer or queue.')
    }
    const revision = positiveIntegerFlag(ctx, 'revision')
    if (revision === undefined) {
      throw new RuntimeClientError('invalid_argument', 'Missing required --revision.')
    }
    const params = parseInput(
      TaskGroupSend,
      {
        groupId: requireStringFlag(ctx, 'group'),
        revision,
        messageId: stringFlag(ctx, 'message-id') ?? randomUUID(),
        text,
        ...(followUps ? { followUps } : {})
      },
      'group send'
    )
    const response = await ctx.client.call<{ message: BotGroupMessage }>(
      'bots.taskGroups.send',
      params
    )
    printResult(response, ctx.json, (value) => formatTaskGroupSend(value.message))
  },

  'group archive': async (ctx) => {
    rejectRemoteSelectionFlags(ctx.flags, TASK_GROUP_SCOPE)
    const groupId = requireStringFlag(ctx, 'group')
    const response = await ctx.client.call<TaskGroupExportPayload>('bots.taskGroups.export', {
      groupId
    })
    const payload = response.result
    const canonicalSnapshot = taskGroupCanonicalJson(payload.snapshot)
    const snapshotSha256 = sha256Hex(canonicalSnapshot)
    if (snapshotSha256 !== payload.snapshotSha256) {
      throw new RuntimeClientError(
        'invalid_runtime_response',
        'The host returned a snapshot whose canonical hash does not match snapshotSha256.'
      )
    }
    const outDir = resolve(ctx.cwd, requireStringFlag(ctx, 'out'))
    await mkdir(outDir, { recursive: true })
    const snapshotPath = join(outDir, 'snapshot.json')
    const manifestPath = join(outDir, 'manifest.json')
    await requireAbsent(snapshotPath, 'Archive snapshot')
    await requireAbsent(manifestPath, 'Archive manifest')
    const manifest = TaskGroupArchiveManifest.parse({
      schemaVersion: 1,
      kind: 'orca-task-group-archive',
      groupId: payload.groupId,
      taskId: payload.taskId,
      exportedAt: payload.exportedAt,
      snapshot: {
        file: 'snapshot.json',
        bytes: Buffer.byteLength(canonicalSnapshot, 'utf8'),
        sha256: snapshotSha256
      }
    })
    await writeFile(snapshotPath, canonicalSnapshot, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    try {
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600
      })
    } catch (error) {
      await unlink(snapshotPath).catch(() => undefined)
      throw error
    }
    const view = {
      groupId: payload.groupId,
      taskId: payload.taskId,
      groupRevision: payload.groupRevision,
      exportedAt: payload.exportedAt,
      snapshotSha256,
      snapshotPath,
      manifestPath
    }
    printResult(
      { ...response, result: view },
      ctx.json,
      (value) =>
        `Archived task ${value.taskId} group ${value.groupId} at revision ${value.groupRevision}.\nSnapshot: ${value.snapshotPath}\nManifest: ${value.manifestPath}\nAfter the Owner confirms closure, delete with: orca group delete --group ${value.groupId} --archive-manifest ${JSON.stringify(value.manifestPath)}`
    )
  },

  'group delete': async (ctx) => {
    rejectRemoteSelectionFlags(ctx.flags, TASK_GROUP_SCOPE)
    const groupId = requireStringFlag(ctx, 'group')
    const archiveManifestPath = resolve(ctx.cwd, requireStringFlag(ctx, 'archive-manifest'))
    const response = await ctx.client.call<TaskGroupDeleteResult>('bots.taskGroups.delete', {
      groupId,
      archiveManifestPath
    })
    printResult(response, ctx.json, (value) =>
      value.alreadyDeleted
        ? `Task group ${value.groupId} was already deleted; archive record is intact (task ${value.taskId}).`
        : `Deleted task group ${value.groupId} after verifying archive ${value.snapshotSha256} (task ${value.taskId}).`
    )
  }
}
