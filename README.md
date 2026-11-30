# Apex-Ultra V8 V45 — BTC scalp race bot (btc-race-4h-20261129-1500)

5-layer Apex-Ultra V8 scalper for the BTC 4h race: L1 anti-chop (range / Kaufman ER), L2 trend + pure-LP entry, L3 $200/bar scale-in, L4 stop / trailing / staged exit, L5 quota engine (micro-probe, trim / re-buy, stale-exit with position-age guard).

- Entry: EMA(17) > EMA(42), ROC(35) >= 50 bps, pureL +9 bps (22 bars), anti-chase ROC(10) < 78 bps; blocked when range(30m) < 56 bps or Kaufman ER(30) < 0.33.
- Scale-in: $200/bar (2x$100), max 5 bars, full $1,000.
- Exit: stop 76 bps, trailing 112 bps after +30 bps, staged exit 2 bars ($100 chunk, then the rest).
- Quota: from scored bar 200, while filled trades < 22 — micro-probe $180.50, trim $186 / re-buy $183 on winning holds (value >= $300), stale-exit (position age >= 20 bars) at bar >= 220.

Built with the make.fun bars-replay SDK (`vendor/makefun-bars.ts`, copied byte-for-byte from the kit). Deterministic: no clock, no environment, no randomness.

Run: `makefun grade-local --kit <kit> --bot . --driver process` (commit first — grade-local grades the commit).
