#!/usr/bin/env node
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(__dirname, '..')
const entry = resolve(projectRoot, 'src/index.ts')

// Use node + tsx package directly to avoid shell quoting issues with spaces in path
const tsxMain = resolve(projectRoot, 'node_modules/tsx/dist/cli.mjs')

const result = spawnSync(process.execPath, [tsxMain, entry, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
  cwd: process.cwd(),
})

process.exit(result.status ?? 1)
