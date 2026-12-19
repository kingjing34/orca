import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import {
  TaskGroupApprovalFile,
  TaskGroupCreate,
  TaskGroupLaunchRequest
} from '../../shared/bots/task-group-api'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'

const MAX_REQUEST_BYTES = 64 * 1024
const MAX_APPROVAL_BYTES = 64 * 1024
const MAX_TASK_CARD_BYTES = 1024 * 1024
export const MAX_TEXT_FILE_BYTES = 512 * 1024
export const TASK_GROUP_SCOPE =
  'task group commands; task groups are launched and archived on this computer.'

type Parser<T> = {
  safeParse(
    value: unknown
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { message?: string; path?: PropertyKey[] }[] } }
}

export function stringFlag(ctx: HandlerContext, name: string): string | undefined {
  const value = ctx.flags.get(name)
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function requireStringFlag(ctx: HandlerContext, name: string): string {
  const value = stringFlag(ctx, name)
  if (!value) {
    throw new RuntimeClientError('invalid_argument', `Missing required --${name}.`)
  }
  return value
}

export function positiveIntegerFlag(ctx: HandlerContext, name: string): number | undefined {
  const raw = stringFlag(ctx, name)
  if (raw === undefined) {
    return undefined
  }
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new RuntimeClientError('invalid_argument', `--${name} must be a positive integer.`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new RuntimeClientError('invalid_argument', `--${name} is too large.`)
  }
  return value
}

export function parseInput<T>(schema: Parser<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path?.length ? ` (${issue.path.map(String).join('.')})` : ''
    throw new RuntimeClientError(
      'invalid_argument',
      `${label} is invalid${where}: ${issue?.message ?? 'schema validation failed'}`
    )
  }
  return parsed.data
}

function parseJson<T>(bytes: Buffer, label: string, schema: Parser<T>): T {
  let value: unknown
  try {
    value = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new RuntimeClientError('invalid_argument', `${label} is not valid JSON.`)
  }
  return parseInput(schema, value, label)
}

export async function readLocalFile(
  path: string,
  label: string,
  maxBytes: number
): Promise<Buffer> {
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch (error) {
    throw new RuntimeClientError(
      'invalid_argument',
      `Cannot read ${label} at ${path}: ${error instanceof Error ? error.message : String(error)}.`
    )
  }
  if (bytes.byteLength === 0) {
    throw new RuntimeClientError('invalid_argument', `${label} is empty: ${path}.`)
  }
  if (bytes.byteLength > maxBytes) {
    throw new RuntimeClientError(
      'invalid_argument',
      `${label} is larger than ${maxBytes} bytes: ${path}.`
    )
  }
  return bytes
}

function relatedPath(baseDirectory: string, value: string): string {
  return isAbsolute(value) ? value : resolve(baseDirectory, value)
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export async function requireAbsent(path: string, label: string): Promise<void> {
  try {
    await access(path)
    throw new RuntimeClientError(
      'invalid_argument',
      `${label} already exists: ${path}. Choose a fresh --out directory.`
    )
  } catch (error) {
    if (error instanceof RuntimeClientError) {
      throw error
    }
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }
}

export async function buildCreateParams(
  ctx: HandlerContext,
  requestPath: string
): Promise<TaskGroupCreate> {
  const absoluteRequest = resolve(ctx.cwd, requestPath)
  const request = parseJson(
    await readLocalFile(absoluteRequest, 'launch request', MAX_REQUEST_BYTES),
    'launch request',
    TaskGroupLaunchRequest
  )
  const base = dirname(absoluteRequest)
  const cardBytes = await readLocalFile(
    relatedPath(base, request.taskCard),
    'task card',
    MAX_TASK_CARD_BYTES
  )
  const taskCardSha256 = sha256Hex(cardBytes)
  const approval = parseJson(
    await readLocalFile(relatedPath(base, request.approval), 'approval file', MAX_APPROVAL_BYTES),
    'approval file',
    TaskGroupApprovalFile
  )
  if (approval.taskId !== request.taskId) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Approval file taskId does not match the launch request.'
    )
  }
  if (approval.taskCardSha256 !== taskCardSha256) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Approval taskCardSha256 does not match the current task card bytes; the card changed after approval or was never approved.'
    )
  }

  const { result } = await ctx.client.call<{ bots: { id: string; name: string }[] }>('bots.list')
  const bySelector = (selector: string): string => {
    const bot =
      result.bots.find((entry) => entry.id === selector) ??
      result.bots.find((entry) => entry.name.toLowerCase() === selector.toLowerCase())
    if (!bot) {
      throw new RuntimeClientError('invalid_argument', `No bot named or identified by ${selector}.`)
    }
    return bot.id
  }
  const defaultResponderBotId = bySelector(request.defaultResponder)
  const resolvedMembers = request.members.map(bySelector)
  if (new Set(resolvedMembers).size !== resolvedMembers.length) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Member names resolve to the same bot more than once.'
    )
  }
  const botIds = [
    defaultResponderBotId,
    ...resolvedMembers.filter((id) => id !== defaultResponderBotId)
  ]
  return parseInput(
    TaskGroupCreate,
    {
      schemaVersion: request.schemaVersion,
      taskId: request.taskId,
      template: request.template,
      groupName: request.groupName,
      botIds,
      defaultResponderBotId,
      taskCardSha256,
      approval: { approvedBy: approval.approvedBy, approvedAt: approval.approvedAt }
    },
    'resolved launch request'
  )
}
