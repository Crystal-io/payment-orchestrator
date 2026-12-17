// Runs the tests and writes their results into the traceability matrix.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'

const report = 'test-results.json'
const file = 'docs/10_quality/traceability_matrix.md'
rmSync(report, { force: true })
const run = spawnSync(`npx vitest run --reporter=default --reporter=json --outputFile=${report}`, { stdio: 'inherit', shell: true })

const results = new Map()
for (const suite of JSON.parse(readFileSync(report, 'utf8')).testResults) {
  for (const t of suite.assertionResults) {
    const id = /^(UC\d{3}-AC-\d{3}) /.exec(t.title)?.[1]
    if (id) results.set(id, t.status === 'passed' ? 'Passed' : 'Failed')
  }
}

let text = readFileSync(file, 'utf8')
let total = 0
text = text.replace(/^\| (UC\d{3}-AC-\d{3}) \|(.*)\|[^|]*\|(\r?)$/gm, (_line, id, middle, cr) => {
  total++
  return `| ${id} |${middle}| ${results.get(id) ?? 'Not run'} |${cr}`
})
const passed = [...results.values()].filter((r) => r === 'Passed').length
const date = new Date().toISOString().slice(0, 10)
const database = process.env.TEST_DB === 'neon' ? 'PostgreSQL on Neon' : 'embedded PostgreSQL (PGlite)'
text = text.replace(/^Last run: .*?(\r?)$/m, `Last run: ${date}, ${database}. **${passed} of ${total} criteria pass.**$1`)
writeFileSync(file, text)
rmSync(report, { force: true })
console.log(`${passed} of ${total} criteria pass`)
process.exit(run.status ?? 1)
