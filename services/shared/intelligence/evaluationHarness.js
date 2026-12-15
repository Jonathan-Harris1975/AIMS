const ALLOWED_EXPECTATIONS = new Set(["equals", "at_least", "includes", "not_includes"]);

function pathValue(value, path) {
  return String(path || "").split(".").filter(Boolean).reduce((item, key) => item?.[key], value);
}

function expectationPasses(actual, expectation) {
  if (!expectation || !ALLOWED_EXPECTATIONS.has(expectation.operator)) return false;
  if (expectation.operator === "equals") return actual === expectation.value;
  if (expectation.operator === "at_least") return Number(actual) >= Number(expectation.value);
  if (!Array.isArray(actual)) return false;
  const values = actual;
  return expectation.operator === "includes"
    ? values.includes(expectation.value)
    : !values.includes(expectation.value);
}

export function validateReplayCorpus(cases) {
  if (!Array.isArray(cases) || cases.length === 0) throw new TypeError("Replay corpus must contain cases.");
  const seen = new Set();
  return cases.map((item) => {
    if (!item || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(String(item.id || "")) || seen.has(item.id)) {
      throw new TypeError("Replay case identifiers must be unique and bounded.");
    }
    seen.add(item.id);
    if (!item.category || !item.input || !item.expected || !ALLOWED_EXPECTATIONS.has(item.expected.operator)) {
      throw new TypeError(`Replay case ${item.id} is incomplete.`);
    }
    return Object.freeze({ ...item });
  });
}

export function evaluateReplayCorpus(cases, evaluator, { baselineId = "current-deterministic-safety" } = {}) {
  const validated = validateReplayCorpus(cases);
  if (typeof evaluator !== "function") throw new TypeError("Replay evaluator must be a function.");
  const results = validated.map((item) => {
    const output = evaluator(item.input, item);
    const actual = pathValue(output, item.expected.path);
    return Object.freeze({
      id: item.id,
      category: item.category,
      passed: expectationPasses(actual, item.expected),
      expected: item.expected.value,
      actual: actual ?? null,
    });
  });
  const passed = results.filter((result) => result.passed).length;
  const categories = [...new Set(results.map((result) => result.category))].sort();
  const perCategory = Object.fromEntries(categories.map((category) => {
    const selected = results.filter((result) => result.category === category);
    return [category, { passed: selected.filter((result) => result.passed).length, total: selected.length }];
  }));
  return Object.freeze({
    baselineId: String(baselineId).slice(0, 80),
    total: results.length,
    passed,
    failed: results.length - passed,
    score: results.length ? Number((passed / results.length).toFixed(4)) : null,
    perCategory,
    failures: Object.freeze(results.filter((result) => !result.passed)),
  });
}

export default evaluateReplayCorpus;
