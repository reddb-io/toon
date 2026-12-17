const sum = (rows, key) => rows.reduce((n, r) => n + Number(r[key]), 0)

export function summarize(rows) {
  const totals = Object.fromEntries(['hit', 'invalidated', 'calls', 'retries', 'correct', 'checks',
    'input', 'output', 'reasoning', 'cached', 'write', 'apiUSD', 'retryUSD', 'rejectedUSD', 'modelMs', 'localMs']
    .map(key => [key, sum(rows, key)]))
  const sorted = rows.map(t => t.localMs + t.modelMs).sort((a, b) => a - b)
  return {
    count: rows.length, ...totals, misses: rows.length - totals.hit,
    firstCorrect: rows.filter(r => r.correct && !r.retries).length,
    recovered: rows.filter(r => r.correct && r.retries).length,
    wrongValues: rows.filter(r => r.ok && !r.correct).length,
    failedRequestsUSD: sum(rows.filter(r => !r.correct), 'apiUSD'),
    apiPerCorrect: totals.correct ? totals.apiUSD / totals.correct : null,
    p50: sorted[Math.ceil(rows.length * .50) - 1], p95: sorted[Math.ceil(rows.length * .95) - 1],
  }
}

export function compare(pairs) {
  const generated = summarize(pairs.map(p => p.generated))
  const catalog = summarize(pairs.map(p => p.catalog))
  return {
    generated, catalog,
    savings: generated.apiPerCorrect && catalog.apiPerCorrect !== null
      ? 1 - catalog.apiPerCorrect / generated.apiPerCorrect : null,
    onlyGenerated: pairs.filter(p => p.generated.correct && !p.catalog.correct).length,
    onlyCatalog: pairs.filter(p => !p.generated.correct && p.catalog.correct).length,
  }
}

// Paired resampling over intent IDs keeps the repeated requests together.
// The results describe the observed mix, not arbitrary deployment traffic.
export function pairedRange(pairs) {
  const ids = [...new Set(pairs.map(p => p.id))]
  const groups = ids.map(id => compare(pairs.filter(r => r.id === id)))
  let seed = 218
  const values = []
  for (let i = 0; i < 5000; i++) {
    let gc = 0, cc = 0, g = 0, c = 0
    for (let j = 0; j < groups.length; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const { generated, catalog } = groups[Math.floor(seed / 2 ** 32 * groups.length)]
      gc += generated.apiUSD
      cc += catalog.apiUSD
      g += generated.correct
      c += catalog.correct
    }
    if (g && c && gc) values.push(1 - cc / c / (gc / g))
  }
  values.sort((a, b) => a - b)
  return values.length ? [values[Math.floor(values.length * .025)], values[Math.floor(values.length * .975)]] : null
}
