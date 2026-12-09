import { readdirSync, rmSync, mkdirSync, copyFileSync, statSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const profile = 'C:/Users/rockzhang/.dsh/profiles/desktop'
const tgzDir = process.env.TEMP + '/sf-pkgs'
const targets = [
  ['rockzhang-dsh-sf-salesforce-development-0.1.2.tgz', 'dsh-sf-salesforce-development'],
  ['rockzhang-dsh-sf-agentforce-adlc-0.1.2.tgz', 'dsh-sf-agentforce-adlc'],
  ['rockzhang-dsh-sf-salesforce-code-quality-0.1.2.tgz', 'dsh-sf-salesforce-code-quality'],
]

const staging = join(process.env.TEMP, 'sf-unpack')
rmSync(staging, { recursive: true, force: true })
mkdirSync(staging, { recursive: true })

for (const [tarball, pkgDir] of targets) {
  const tgz = join(tgzDir, tarball)
  const dest = join(profile, 'node_modules/@rockzhang', pkgDir)
  if (!existsSync(tgz)) {
    console.log(`MISSING ${tgz}`)
    continue
  }
  // tar ships with Windows 10+ and keeps this dependency-free.
  const work = join(staging, pkgDir)
  mkdirSync(work, { recursive: true })
  execFileSync('tar', ['-xzf', tgz, '-C', work], { stdio: 'inherit' })
  const packaged = join(work, 'package')
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  copyTree(packaged, dest)
  console.log(`replaced ${pkgDir}`)
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copyTree(s, d)
    else if (entry.isSymbolicLink()) continue
    else copyFileSync(s, d)
  }
}
