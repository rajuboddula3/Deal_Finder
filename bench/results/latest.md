Baseline: 10 tasks per model, effort=low, 2026-12-17

| Model | Success | Valid JSON (1st try) | Valid JSON (after 1 retry) | Retries | Median latency | Median time to first text | Total cost | Cost / task |
|---|---|---|---|---|---|---|---|---|
| claude-haiku-5-5 | 9/10 (90%) | 100% | 100% | 0 | 3.47 s | 1.12 s | $0.0044 | $0.00044 |
| claude-sonnet-5-5 | 9/10 (90%) | 100% | 100% | 0 | 4.65 s | 0.63 s | $0.0817 | $0.00817 |

Failures:
- claude-haiku-5-5 / t05-eur-shoes: original 139.99 != null
- claude-sonnet-5-5 / t05-eur-shoes: original 139.99 != null
