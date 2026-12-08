# Price model check

Fitted only on bitcoin prices from 2012-01-01 to 2020-12-31, then 1000 paths simulated from 2021-01-01 ($29,403) to 2026-12-08 and compared with what really happened. Public prices only.

Fit to 2020-12-31: straight exponent 5.69, curved local exponent 4.61; volatility 1.80 × years^-0.40; half-life 9.1 months; next cycle top 2021-12-28 at ×3.99 of trend.

| Trend | Cycle | Days inside the middle 50% | Days inside 5%-95% | Highest close 2021-2022: real, and where it ranks among the paths | Lowest close 2022-2023: real, and where it ranks among the paths | Highest close 2024-2025: real, and where it ranks among the paths | Last close 2026-12-08: real, and where it ranks among the paths |
|---|---|---:|---:|---|---|---|---|
| curved | off | 38% | 80% | $67,559, 86% of paths lower | $15,766, 45% of paths lower | $124,728, 86% of paths lower | $47,372, 14% of paths lower |
| curved | on | 30% | 72% | $67,559, 19% of paths lower | $15,766, 34% of paths lower | $124,728, 36% of paths lower | $47,372, 4% of paths lower |
| straight | off | 43% | 84% | $67,559, 63% of paths lower | $15,766, 19% of paths lower | $124,728, 30% of paths lower | $47,372, 0% of paths lower |
| straight | on | 29% | 62% | $67,559, 7% of paths lower | $15,766, 5% of paths lower | $124,728, 1% of paths lower | $47,372, 0% of paths lower |
| slowing | off | 37% | 91% | $67,559, 80% of paths lower | $15,766, 38% of paths lower | $124,728, 77% of paths lower | $47,372, 10% of paths lower |
| slowing | on | 36% | 74% | $67,559, 16% of paths lower | $15,766, 23% of paths lower | $124,728, 25% of paths lower | $47,372, 2% of paths lower |

A well-calibrated model has about 50% of days inside its middle 50% band and about 90% inside its 5%-95% band, and real events ranking neither near 0% nor near 100%.
