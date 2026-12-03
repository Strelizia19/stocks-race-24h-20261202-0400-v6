# stocks-race-24h-20261202-0400-v6 — "240-bar-high rider, sliced entries"

Long-only momentum bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX),
written from scratch against the dev-window bars in the kit.

## Idea

One rule, applied identically to every symbol. A symbol is **strong** when
all four hold at a bar's close:

- 60-bar return >= 12x its own mean absolute 1-minute log-return (ATR),
- 240-bar return > +50 bps,
- close within 30 bps of its 240-bar high,
- 60-bar average above its 240-bar average.

So entries only fire on a genuine, still-rising leg — never on a bounce
and never far below the highs, where the day's chop lives.

A fresh entry is bought in three slices (50% / 30% / 20% of the symbol's
size) over the next few bars while the signal stays strong. Each slice is
its own tranche with its own entry price and peak: half of a tranche is
sold at +250 bps, the rest rides a 100 bps trailing stop from its peak,
with a -180 bps hard stop and a 500-bar maximum hold. A 10-bar cooldown
follows a full exit.

Sizes (USDC): NVDAX 480, TSLAX 300, QQQX 150, SPYX 150 — set from how far
each symbol actually moves in a day. The ETFs move so little per minute
that they only earn their keep on a strong leg.

## Local dev-window grade (simulator, before the harness grade)

Python simulator with the harness's exact fill model (fill at next bar's
open, 10 bps fee, 5 bps slippage, constant-product impact vs the bar's
open depth, 50% weight cap, same-reply cash cap):

- Net PnL **+$16.08**, **36 trades**, max drawdown **0.53%**,
  2x-fee PnL **+$13.60** (fees $2.48).
- Per symbol: NVDAX +$10.90, TSLAX +$6.02, QQQX -$0.64, SPYX -$0.19.
- Sensitivity: PnL stays +$14.75…+$16.43 across k 10–16, trail 120–150,
  TP1 200–300; only a tight 80 bps trail or a 300-bar max hold hurt
  materially, so neither is used.

## Run

`node main.ts` — speaks `agent-fun/bars-replay/v1` on stdin/stdout via
`vendor/makefun-bars.ts` (the kit SDK shim, copied byte-for-byte).
Deterministic: no clock, no environment, no randomness.

## License

MIT — see `LICENSE`.
