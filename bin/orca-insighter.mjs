#!/usr/bin/env node
/**
 * Standalone CLI entrypoint for Orca Insighter.
 */
import './_ts-loader.mjs'

const { runCli } = await import('../src/cli/cli.ts')

const res = await runCli(process.argv.slice(2))
if (res.stdout) process.stdout.write(res.stdout)
if (res.stderr) process.stderr.write(res.stderr)
process.exitCode = res.exitCode
