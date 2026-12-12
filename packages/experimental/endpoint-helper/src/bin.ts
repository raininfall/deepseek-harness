#!/usr/bin/env node
/**
 * `dsh-endpoint-helper` command: run the Windows execution endpoint helper.
 *
 * The command loads or generates the deployment secret, prints where it is, and starts the
 * listener. Importing this module has no effect, so a test or an embedding process can load it
 * without binding a port.
 * @module @deepseek-ai/dsh-endpoint-helper/bin
 */
import { errorMessage } from '@deepseek-ai/dsh-error'
import { helperUsage, parseHelperArgs, type HelperArguments } from './args.ts'
import { startEndpointHelper, type RunningEndpointHelper } from './index.ts'
import { loadOrCreateSecret, type LoadOrCreateSecretResult } from './secret.ts'

/** Write one line to standard output. */
function print(line: string): void {
  process.stdout.write(`${line}\n`)
}

/** Write one line to standard error. */
function report(line: string): void {
  process.stderr.write(`${line}\n`)
}

/**
 * Run one command line to completion.
 * @param argv - arguments after the executable.
 * @returns the process exit code: 0 on success or help, 2 on a usage error, 1 on a startup failure.
 */
async function main(argv: readonly string[]): Promise<number> {
  let args: HelperArguments
  try {
    args = parseHelperArgs(argv)
  } catch (error) {
    report(`dsh-endpoint-helper: ${errorMessage(error)}`)
    report('Run `dsh-endpoint-helper --help` for usage.')
    return 2
  }
  if (args.help) {
    process.stdout.write(helperUsage())
    return 0
  }

  let loaded: LoadOrCreateSecretResult
  try {
    loaded = loadOrCreateSecret(args.secretFile)
  } catch (error) {
    report(`dsh-endpoint-helper: ${errorMessage(error)}`)
    return 1
  }
  if (args.showSecret) {
    print(`secret: ${loaded.secret}`)
    return 0
  }
  print(`secret file: ${args.secretFile}`)
  // The generated value is printed once, so an operator can copy it into the host configuration;
  // later runs only report where the file is.
  if (loaded.created) print(`generated secret: ${loaded.secret}`)

  let helper: RunningEndpointHelper
  try {
    helper = await startEndpointHelper({
      secret: loaded.secret,
      port: args.port,
      bind: args.bind,
      log: print,
    })
  } catch (error) {
    report(`dsh-endpoint-helper: ${errorMessage(error)}`)
    return 1
  }
  print(`listening on ${args.bind}:${String(helper.port)}`)
  await waitForShutdown(helper)
  return 0
}

/**
 * Keep the process alive until a termination signal closes the helper.
 * @param helper - running helper to close.
 * @returns a promise that settles once the helper is closed and the signal handlers are released.
 */
function waitForShutdown(helper: RunningEndpointHelper): Promise<void> {
  return new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      void helper.close().then(() => { resolve() }, (error: unknown) => {
        report(`dsh-endpoint-helper: shutdown failed: ${errorMessage(error)}`)
        resolve()
      })
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
}

// Only the executable entry runs the command; importing this module registers nothing.
if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
