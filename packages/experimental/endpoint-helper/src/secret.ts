/**
 * Deployment secret of the Windows execution endpoint helper.
 *
 * The helper and its host share one 256-bit value written as 64 hexadecimal characters.
 * First run generates it under the harness home and restricts the file to the deploying account,
 * so an operator never has to produce or transcribe randomness. An existing file is only read: a
 * helper never rotates the secret behind the host's configuration.
 *
 * The Windows restriction is an `icacls` call rather than a mode bit, because Windows file modes do
 * not express an access-control list. Other platforms tighten the file mode instead.
 * @module @deepseek-ai/dsh-endpoint-helper/secret
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { errorMessage, HarnessError } from '@deepseek-ai/dsh-error'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** Directory under the harness home that holds the endpoint secret. */
const SECRET_DIRECTORY = 'endpoint'

/** File name of the endpoint secret inside that directory. */
const SECRET_FILE = 'secret'

/** Random bytes behind one 256-bit endpoint secret. */
const SECRET_BYTES = 32

/** Exactly the 64 hexadecimal characters a stored secret holds; either case, like the host's schema. */
const SECRET_PATTERN = /^[0-9a-f]{64}$/i

/** Mode applied to the secret's parent directory. */
const SECRET_DIRECTORY_MODE = 0o700

/** Mode applied to the secret file on every platform. */
const SECRET_FILE_MODE = 0o600

/** Failure classes the deployment secret reports. */
export type EndpointSecretErrorCode =
  | 'SECRET_EMPTY'
  | 'SECRET_INVALID'
  | 'SECRET_UNREADABLE'
  | 'SECRET_WRITE_FAILED'
  | 'SECRET_ACL_FAILED'

/** A deployment-secret failure, always naming the file rather than the secret value. */
export class EndpointSecretError extends HarnessError {
  /** Stable failure class callers route on rather than parsing the message. */
  declare readonly code: EndpointSecretErrorCode
}

/**
 * Run one platform access-control command for a secret file.
 *
 * The file comes first so a caller can hand the absolute path to the command unchanged.
 */
export type SecretAclRunner = (file: string, args: readonly string[]) => void

/** Settings shared by the secret readers and the ACL restriction. */
export interface EndpointSecretOptions {
  /** Replaces the platform access-control command; tests inject a recorder. */
  readonly runner?: SecretAclRunner
  /** Platform whose restriction rules apply; defaults to the running one, and tests override it. */
  readonly platform?: NodeJS.Platform
}

/** Result of reading or creating the deployment secret. */
export interface LoadOrCreateSecretResult {
  /** The 64 lowercase hexadecimal characters the helper and host share; an uppercase file is normalized. */
  readonly secret: string
  /** Whether this call generated the file. */
  readonly created: boolean
}

/**
 * Resolve the default secret path under the harness home.
 * @param home - explicit harness-home override; omission uses `$DSH_HOME`, then `~/.dsh`.
 * @returns the absolute path `<dshHome>/endpoint/secret`.
 */
export function defaultSecretPath(home?: string): string {
  // resolveDshHome reads an unset home as "not configured", so passing undefined keeps the
  // environment override and the default home in effect.
  const resolved = resolveDshHome(home)
  return join(resolved, SECRET_DIRECTORY, SECRET_FILE)
}

/**
 * Read the deployment secret, generating it on first run.
 *
 * An absent file is created with a parent directory mode of 0700, the secret plus a trailing
 * newline at file mode 0600, and the platform access-control restriction. A present file is read,
 * trimmed, validated, and re-restricted; it is never rewritten.
 * @param path - secret file to read or create.
 * @param options - access-control runner and platform override for tests.
 * @returns the secret and whether this call generated the file.
 * @throws EndpointSecretError when the file cannot be read or written, or its content is not 64
 *   hexadecimal characters; the message names the file and never contains the value.
 */
export function loadOrCreateSecret(path: string, options: EndpointSecretOptions = {}): LoadOrCreateSecretResult {
  const existing = readSecretFile(path)
  if (existing !== undefined) {
    restrictSecretFileAcl(path, options)
    return { secret: existing, created: false }
  }
  const secret = randomBytes(SECRET_BYTES).toString('hex')
  try {
    mkdirSync(dirname(path), { recursive: true, mode: SECRET_DIRECTORY_MODE })
    // `wx` fails instead of truncating a file another process created after the read above.
    writeFileSync(path, `${secret}\n`, { flag: 'wx', mode: SECRET_FILE_MODE })
  } catch (error) {
    throw new EndpointSecretError(
      `could not create the endpoint secret file ${path}: ${errorMessage(error)}`,
      'SECRET_WRITE_FAILED',
      { cause: error },
    )
  }
  restrictSecretFileAcl(path, options)
  return { secret, created: true }
}

/**
 * Restrict a secret file to the account that deploys the helper.
 *
 * Windows runs `icacls <file> /inheritance:r /grant:r "<account>:F"`, which removes inherited
 * entries and grants full control to the deploying account alone. Other platforms apply file mode
 * 0600.
 * @param path - secret file to restrict.
 * @param options - access-control command and platform override for tests.
 * @throws EndpointSecretError when the platform access-control command fails.
 */
export function restrictSecretFileAcl(path: string, options: EndpointSecretOptions = {}): void {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    chmodSync(path, SECRET_FILE_MODE)
    return
  }
  const account = userInfo().username
  const runner = options.runner ?? runIcacls
  runner(path, ['/inheritance:r', '/grant:r', `${account}:F`])
}

/**
 * Read and validate an existing secret file.
 * @param path - secret file to read.
 * @returns the trimmed secret, or undefined when the file does not exist.
 * @throws EndpointSecretError when the file cannot be read or its content is malformed.
 */
function readSecretFile(path: string): string | undefined {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new EndpointSecretError(
      `could not read the endpoint secret file ${path}: ${errorMessage(error)}`,
      'SECRET_UNREADABLE',
      { cause: error },
    )
  }
  const secret = content.trim()
  if (!SECRET_PATTERN.test(secret)) {
    throw new EndpointSecretError(
      `endpoint secret file ${path} must contain exactly 64 hexadecimal characters, found ${describeSecretText(secret)}`,
      secret.length === 0 ? 'SECRET_EMPTY' : 'SECRET_INVALID',
    )
  }
  // The host accepts either case for the same 32 bytes, so a hand-copied value is not rejected here.
  return secret.toLowerCase()
}

/**
 * Describe malformed secret content without revealing it.
 * @param secret - trimmed file content.
 * @returns a description of what is wrong, never the characters themselves.
 */
function describeSecretText(secret: string): string {
  if (secret.length === 0) return 'an empty file'
  if (secret.length !== 64) return `${String(secret.length)} characters`
  return 'characters outside 0-9a-f'
}

/**
 * Restrict one file with `icacls`, the platform's access-control command.
 * @param file - secret file to restrict.
 * @param args - arguments after the file path.
 * @throws EndpointSecretError when `icacls` cannot run or reports a failure.
 */
function runIcacls(file: string, args: readonly string[]): void {
  const result = spawnSync('icacls', [file, ...args], { encoding: 'utf8' })
  if (result.error !== undefined) {
    throw new EndpointSecretError(
      `could not run icacls on ${file}: ${result.error.message}`,
      'SECRET_ACL_FAILED',
      { cause: result.error },
    )
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || `exit code ${String(result.status)}`
    throw new EndpointSecretError(`icacls could not restrict ${file}: ${detail}`, 'SECRET_ACL_FAILED')
  }
}
