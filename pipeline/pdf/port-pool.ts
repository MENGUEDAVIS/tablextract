import { fork, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { PdfTable } from '../../src/pdf/index.ts'

// A pool of long-lived child processes running the PDF port (src/pdf/) on files, with a per-file timeout (the child is
// killed and replaced) and recycling every `recycle` files (pdf.js memory).
//   const pool = portPool({ workers: 6, timeoutMs: 60_000 })
//   const { ok, tables, error, ms } = await pool.run('a.pdf', { maxPages: 40 })
//   await pool.close()

export type PortResult = { ok: boolean; tables: PdfTable[]; error?: string; ms: number }
type Job = { file: string; maxPages?: number; done: (r: PortResult) => void }
type Worker = { child: ChildProcess; busy: Job | null; timer: NodeJS.Timeout | null; t0: number; count: number; retired: boolean }

const SELF = fileURLToPath(import.meta.url)

export function portPool(opts: { workers?: number; timeoutMs?: number; recycle?: number; maxOldSpaceMb?: number } = {}) {
	const n = opts.workers ?? 6, timeoutMs = opts.timeoutMs ?? 60_000, recycle = opts.recycle ?? 300
	const queue: Job[] = []
	const workers: Worker[] = []
	let closed = false

	const spawnWorker = (): Worker => {
		const child = fork(SELF, ['--port-worker'], { execArgv: [`--max-old-space-size=${opts.maxOldSpaceMb ?? 3072}`], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
		const w: Worker = { child, busy: null, timer: null, t0: 0, count: 0, retired: false }
		child.stderr?.on('data', () => {})
		child.on('message', (msg: any) => finish(w, { ok: msg.ok, tables: msg.tables ?? [], error: msg.error, ms: Date.now() - w.t0 }))
		child.on('exit', () => {
			if (w.busy) finish(w, { ok: false, tables: [], error: 'worker exited', ms: Date.now() - w.t0 }, true)
			const i = workers.indexOf(w)
			if (i >= 0) workers.splice(i, 1)
			if (!closed) { workers.push(spawnWorker()); pump() }
		})
		return w
	}
	const finish = (w: Worker, r: PortResult, dead = false) => {
		const job = w.busy
		if (!job) return
		w.busy = null
		if (w.timer) clearTimeout(w.timer)
		job.done(r)
		if (dead || ++w.count >= recycle) { w.retired = true; if (!dead) w.child.kill('SIGKILL') }
		pump()
	}
	const pump = () => {
		for (const w of workers) {
			if (w.busy || w.retired || !w.child.connected || !queue.length) continue
			const job = queue.shift()!
			w.busy = job
			w.t0 = Date.now()
			w.timer = setTimeout(() => { finish(w, { ok: false, tables: [], error: 'timeout', ms: timeoutMs }, true); w.child.kill('SIGKILL') }, timeoutMs)
			w.child.send({ file: job.file, maxPages: job.maxPages })
		}
	}
	for (let i = 0; i < n; i++) workers.push(spawnWorker())
	return {
		run: (file: string, o: { maxPages?: number } = {}) => new Promise<PortResult>((done) => { queue.push({ file, maxPages: o.maxPages, done }); pump() }),
		close: async () => { closed = true; for (const w of workers) w.child.kill('SIGKILL') },
	}
}

if (process.argv[1] === SELF && process.argv.includes('--port-worker')) {
	const { pdfTables } = await import('../../src/pdf/index.ts')
	process.on('message', async (msg: { file: string; maxPages?: number }) => {
		try {
			const errors: string[] = []
			const tables = await pdfTables(readFileSync(msg.file), { maxPages: msg.maxPages, onError: (e) => errors.push(String(e).slice(0, 200)) })
			process.send!({ ok: true, tables, error: errors.length ? errors.join('; ') : undefined })
		} catch (e) {
			process.send!({ ok: false, tables: [], error: String(e).slice(0, 300) })
		}
	})
}
