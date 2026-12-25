import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const docs = ['README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'THIRD-PARTY-NOTICES.md']

// Shared by the read-only doctor and the mandatory guardrails.
export function configIssues(root) {
  const read = path => readFileSync(join(root, path), 'utf8')
  const issues = []
  const styles = ['.prettierrc', 'ui/.prettierrc'].map(file => {
    const config = JSON.parse(read(file))
    if ('pluginSearchDirs' in config) issues.push(`${file} contains deprecated pluginSearchDirs`)
    return config
  })
  if (!isDeepStrictEqual(...styles)) issues.push('Root and UI Prettier settings differ')

  for (const doc of docs) {
    for (const [, target] of read(doc).matchAll(/\]\(([^)\s]+)(?:\s+["'][^)]*["'])?\)/g)) {
      if (/^(?:[a-z]+:|#|\/\/)/i.test(target)) continue
      const path = decodeURIComponent(target.split(/[?#]/)[0])
      if (!existsSync(join(root, path))) issues.push(`Broken link in ${doc} to ${target}`)
    }
  }
  return issues
}
