import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'

// Minimal headless Chrome driver over --remote-debugging-pipe (CDP on fds 3/4, NUL-terminated JSON).
// One process, one tab, reused for many printToPDF calls.

export const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

export class Chrome {
	proc: ChildProcess
	private id = 0
	private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
	private listeners: ((m: any) => void)[] = []
	private buf = ''
	private session = ''
	dead = false
	userDataDir: string

	constructor(userDataDir: string) {
		this.userDataDir = userDataDir
		rmSync(userDataDir, { recursive: true, force: true })
		mkdirSync(userDataDir, { recursive: true })
		this.proc = spawn(CHROME, [
			'--headless=new', '--remote-debugging-pipe', `--user-data-dir=${userDataDir}`, '--no-first-run', '--no-default-browser-check',
			'--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--mute-audio', '--hide-scrollbars',
			'--allow-file-access-from-files', 'about:blank',
		], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
		const out = this.proc.stdio[4] as NodeJS.ReadableStream
		out.setEncoding('utf8')
		out.on('data', (d: string) => {
			this.buf += d
			let i: number
			while ((i = this.buf.indexOf('\0')) >= 0) {
				const msg = JSON.parse(this.buf.slice(0, i))
				this.buf = this.buf.slice(i + 1)
				if (msg.id !== undefined && this.pending.has(msg.id)) {
					const p = this.pending.get(msg.id)!
					this.pending.delete(msg.id)
					if (msg.error) p.reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`))
					else p.resolve(msg.result)
				} else for (const l of this.listeners) l(msg)
			}
		})
		this.proc.on('exit', () => {
			this.dead = true
			for (const p of this.pending.values()) p.reject(new Error('chrome exited'))
			this.pending.clear()
		})
	}

	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
		if (this.dead) return Promise.reject(new Error('chrome is dead'))
		const id = ++this.id
		const msg = JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject })
			;(this.proc.stdio[3] as NodeJS.WritableStream).write(msg + '\0')
		})
	}

	waitFor(pred: (m: any) => boolean, timeoutMs: number): Promise<any> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => { this.listeners = this.listeners.filter((x) => x !== l); reject(new Error('timeout')) }, timeoutMs)
			const l = (m: any) => {
				if (!pred(m)) return
				clearTimeout(timer)
				this.listeners = this.listeners.filter((x) => x !== l)
				resolve(m)
			}
			this.listeners.push(l)
		})
	}

	async open() {
		const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' })
		const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true })
		this.session = sessionId
		await this.send('Page.enable', {}, sessionId)
	}

	// Loads a file:// URL, waits for load + fonts, prints. Returns the PDF bytes.
	async print(url: string, opts: Record<string, unknown>, timeoutMs = 60_000): Promise<Buffer> {
		const loaded = this.waitFor((m) => m.method === 'Page.loadEventFired' && m.sessionId === this.session, timeoutMs)
		await this.send('Page.navigate', { url }, this.session)
		await loaded
		await this.send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true }, this.session)
		const res = await Promise.race([
			this.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: false, ...opts }, this.session),
			new Promise((_, rej) => setTimeout(() => rej(new Error('print timeout')), timeoutMs)),
		]) as { data: string }
		return Buffer.from(res.data, 'base64')
	}

	async close() {
		if (!this.dead) {
			const exited = new Promise((r) => this.proc.once('exit', r))
			try { this.proc.kill('SIGKILL') } catch {}
			await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))])
		}
		try { rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 3 }) } catch {}
	}
}
