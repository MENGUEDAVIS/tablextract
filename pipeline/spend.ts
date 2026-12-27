import { creditsUsed, CONTEXT_BUDGET } from './context.ts'

// Prints total spend so far: OpenRouter usage + BYOK usage (from GET /api/v1/key) and Context credits (from our log).
// set -a; source ~/.config/cursed-tables/keys.env; set +a; node pipeline/spend.ts

const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` } })
const d = ((await res.json()) as any).data
const total = d.usage + (d.byok_usage ?? 0)
console.log(JSON.stringify({ openrouter: { usage: +d.usage.toFixed(2), byok: +(d.byok_usage ?? 0).toFixed(2), total: +total.toFixed(2), budget: 242, left: +(242 - total).toFixed(2) }, context: { used: creditsUsed(), budget: CONTEXT_BUDGET } }))
