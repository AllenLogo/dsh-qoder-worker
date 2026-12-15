#!/usr/bin/env node
/**
 * Add one Qoder account to this profile.
 *
 * The profile patch carries hand-written comments and `!!js` expressions, so it is
 * edited as text rather than parsed-and-rewritten: a YAML round trip would drop both.
 * The account block is cloned from an existing account of the same region, which is
 * what makes the model catalog (and its enable/context/image settings) come along.
 *
 * Usage:
 *   node scripts/add-account.mjs --id second --label "Qoder 第二个人" [--vpc example-tenant] [--copy personal]
 *
 * After it runs, save that account's PAT and restart DSH:
 *   - PAT goes into $DSH_HOME/.credentials.yaml under QODER_PAT_<ID>
 *   - restart your DSH process (for example `dsh web` or your supervisor)
 */

import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}

// An explicit --profile-dir wins; otherwise DSH_HOME and DSH_PROFILE_DIR must agree.
// A mismatch means the two variables describe different profiles, and writing the
// patch of one while reporting the credentials of the other edits the wrong file.
const explicitDir = arg('profile-dir')
const homeEnv = process.env.DSH_HOME?.trim()
const profileEnv = process.env.DSH_PROFILE_DIR?.trim()
if (explicitDir === undefined && homeEnv && profileEnv && !profileEnv.startsWith(`${homeEnv}/`)) {
  console.error('refusing to run: DSH_PROFILE_DIR is not inside DSH_HOME')
  console.error(`  DSH_HOME        = ${homeEnv}`)
  console.error(`  DSH_PROFILE_DIR = ${profileEnv}`)
  console.error('pass --profile-dir explicitly to choose the profile to edit.')
  process.exit(1)
}
const dshHome = (explicitDir !== undefined
  ? dirname(dirname(explicitDir))
  : homeEnv) || join(homedir(), '.dsh')
const profileDir = explicitDir ?? profileEnv ?? join(dshHome, 'profiles', 'web')
const patchPath = join(profileDir, 'cordis.patch.yml')
const credPath = join(dshHome, '.credentials.yaml')

const apply = args.includes('--apply')
const id = arg('id')
const label = arg('label')
const vpc = arg('vpc')
const copyFrom = arg('copy')
const region = arg('region', 'china')

if (!id) {
  console.error('usage: node scripts/add-account.mjs --id <slug> [--label <name>] [--vpc <instance>] [--copy <accountId>] [--region china|global]')
  process.exit(2)
}
// The id becomes a provider route segment and part of the credential reference.
if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || id.length > 40) {
  console.error(`invalid --id "${id}": use lowercase letters, digits and hyphens (max 40)`)
  process.exit(2)
}

// Guardrail: never edit a path that is not the profile this command was pointed at.
if (!existsSync(patchPath)) {
  console.error(`no profile patch at ${patchPath}`)
  console.error('pass the real paths explicitly, e.g.:')
  console.error('  DSH_HOME=$HOME/.dsh DSH_PROFILE_DIR=$HOME/.dsh/profiles/web node scripts/add-account.mjs --id <slug> --apply')
  process.exit(1)
}
const text = readFileSync(patchPath, 'utf8')
const lines = text.split('\n')

// Locate the qoder-worker entry and its `accounts:` line.
const entryAt = lines.findIndex(line => line.startsWith('- id: qoder-worker'))
if (entryAt < 0) {
  console.error('cordis.patch.yml has no "- id: qoder-worker" entry')
  process.exit(1)
}
let accountsAt = -1
for (let i = entryAt + 1; i < lines.length; i++) {
  if (lines[i].startsWith('- ') && !lines[i].startsWith('  ')) break
  if (lines[i].trimEnd() === '    accounts:') { accountsAt = i; break }
}
if (accountsAt < 0) {
  console.error('the qoder-worker entry has no "    accounts:" list to append to')
  process.exit(1)
}

// Collect the existing account blocks, so duplicates are refused and a template
// with a real model catalog can be cloned.
const blocks = []
let current = null
for (let i = accountsAt + 1; i < lines.length; i++) {
  const line = lines[i]
  if (line.startsWith('- ') && !line.startsWith('  ')) break
  if (/^ {6}- id: /.test(line)) {
    current = { start: i, end: i }
    blocks.push(current)
    continue
  }
  if (current === null) {
    // A non-list line means the list ended (e.g. a sibling key at 4 spaces).
    if (/^ {4}[a-zA-Z]/.test(line)) break
    continue
  }
  if (line.trim().length === 0) continue
  if (/^ {4}[a-zA-Z]/.test(line)) break
  current.end = i
}

function fieldOf(block, name) {
  for (let i = block.start; i <= block.end; i++) {
    // `id` sits on the list marker itself (`      - id: x`); every other field is
    // a plain key at eight spaces.
    const pattern = name === 'id' ? /^ {6}- id: (.*)$/ : new RegExp(`^ {8}${name}: (.*)$`)
    const m = lines[i].match(pattern)
    if (m) return m[1].trim()
  }
  return undefined
}

const existingIds = blocks.map(block => fieldOf(block, 'id')).filter(Boolean)
if (existingIds.includes(id)) {
  console.error(`account "${id}" already exists (accounts: ${existingIds.join(', ')})`)
  process.exit(1)
}
if (blocks.length === 0) {
  console.error('no existing account to clone a model catalog from; add one by hand first')
  process.exit(1)
}

// Prefer the requested source, then any account on the same deployment kind.
const source = (copyFrom !== undefined ? blocks.find(block => fieldOf(block, 'id') === copyFrom) : undefined)
  ?? blocks.find(block => (fieldOf(block, 'vpcInstance') === undefined) === (vpc === undefined)
    && fieldOf(block, 'region') === region)
  ?? blocks[0]

// Clone the source block's `models:` subtree verbatim (indentation is preserved).
let modelsStart = -1
for (let i = source.start; i <= source.end; i++) {
  if (/^ {8}models:\s*$/.test(lines[i])) { modelsStart = i; break }
}
if (modelsStart < 0) {
  console.error('the source account has no models list to clone')
  process.exit(1)
}
const modelLines = lines.slice(modelsStart + 1, source.end + 1)

const indent = '      '
const head = [
  `${indent}# 由 scripts/add-account.mjs 添加（${new Date().toISOString().slice(0, 10)}）`,
  `${indent}- id: ${id}`,
  `${indent}  label: ${label ?? (vpc === undefined ? `Qoder ${id}` : `Qoder ${vpc} VPC`)}`,
  `${indent}  region: ${region}`,
  ...vpc === undefined ? [] : [`${indent}  vpcInstance: ${vpc}`],
  `${indent}  kind: ${vpc === undefined ? 'personal' : 'enterprise'}`,
  `${indent}  enabled: true`,
  // An enterprise tenant serves no daily campaign, so a new VPC account starts off.
  `${indent}  autoCheckIn: ${vpc === undefined ? 'true' : 'false'}`,
  `${indent}  checkInMinute: 600`,
  `${indent}  models:`,
]

// Insert right after `accounts:` so the new account is the first group shown.
const next = [
  ...lines.slice(0, accountsAt + 1),
  ...head,
  ...modelLines,
  ...lines.slice(accountsAt + 1),
]

const blockText = [...head, ...modelLines].join('\n')
console.log(`target profile patch: ${patchPath}`)
console.log(`target credentials:   ${credPath}`)
console.log('\n--- account block to insert right after "    accounts:" ---')
console.log(blockText.split('\n').slice(0, 12).join('\n'))
console.log(`... (${modelLines.length} model lines follow)`)
if (!apply) {
  console.log('\nDRY RUN. Nothing written. Re-run with --apply to write it.')
  process.exit(0)
}

const temporary = `${patchPath}.${randomUUID()}.tmp`
try {
  writeFileSync(temporary, next.join('\n'), { mode: 0o600 })
  renameSync(temporary, patchPath)
} finally {
  rmSync(temporary, { force: true })
}

const ref = `QODER_PAT_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
const credText = readFileSync(credPath, 'utf8')
const hasRef = new RegExp(`\\n  ${ref}: `).test(credText)

console.log(`added account "${id}" (${vpc === undefined ? 'public site' : `VPC ${vpc}`}, region ${region})`)
console.log(`  provider group: dsh-qoder-worker-${id}`)
console.log(`  cloned models from account "${fieldOf(source, 'id')}": ${Math.max(0, modelLines.length)} lines`)
if (hasRef) {
  console.log(`  credential ${ref} already present`)
} else {
  console.log(`\nNEXT: save that account's PAT into ${credPath}, under refs as:`)
  console.log(`  ${ref}: <the PAT>`)
  console.log('  (mode 0600; or set it from 设置 → 模型 → Qoder 账号)')
}
console.log('\nThen restart your DSH process (for example `dsh web`).')
