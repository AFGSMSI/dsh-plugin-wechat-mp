import { createServer } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Adapter, ElementRegistry, PlatformError, defineMode } from "@deepseek-ai/cordis-plugin-im-core";
import { h, normalize } from "@deepseek-ai/satori-element";
import z from "@deepseek-ai/schemastery";
import { createHash } from "node:crypto";
// src/config.ts
/**
* Configuration of the official-account adapter.
*
* A 公众号 (a 测试号 is enough for personal use) reaches this adapter in one direction only: WeChat posts a follower's
* message to `callbackUrl`, and the answer leaves through the 客服消息 API. `appSecret` and `token` are platform
* secrets, so both are marked with the `secret` role and masked by the settings UI.
*
* @module @deepseek-ai/cordis-plugin-im-adapter-wechat/config
*/
/** Production API host; a 测试号 uses the same domain. */
const DEFAULT_API_BASE = "https://api.weixin.qq.com";
/** Path the 公众号后台 has to be given; the tunnel in front of the adapter preserves it. */
const DEFAULT_CALLBACK_PATH = "/wechat/mp";
/** Default callback port; 8787 is the repository convention for an adapter's local listener. */
const DEFAULT_CALLBACK_PORT = 8787;
const Config = z.object({
	appId: z.string().required().description("公众号 AppID（测试号在“接口配置信息”上方）。"),
	appSecret: z.string().role("secret").required().description("公众号 AppSecret。"),
	token: z.string().role("secret").default("").description("服务器配置里的 Token，用于校验微信回调签名。"),
	host: z.string().default("127.0.0.1").description("回调服务监听地址；对公网暴露请走隧道。"),
	port: z.natural().default(DEFAULT_CALLBACK_PORT).description("回调服务监听端口。"),
	path: z.string().default(DEFAULT_CALLBACK_PATH).description("回调路径，需与公众号后台填写的 URL 路径一致。"),
	apiBase: z.string().role("url").default(DEFAULT_API_BASE).description("微信 API 基地址，测试号同样走这个域名。"),
	textLimit: z.natural().default(1800).description("单条客服消息的最大字符数，超出会被拆成多条。"),
	textBytes: z.natural().default(2e3).description("单条客服消息的最大字节数（UTF-8）；微信硬上限 2048，中文一字约 3 字节。"),
	maxParts: z.natural().default(5).description("一条用户消息最多回几条；微信限 5 条/48 小时，第 6 条返回 45047。"),
	logFile: z.string().default("").description("可选：上报与发送的 JSON Lines 追踪文件路径（桌面版读不到宿主日志时用）。")
}).description("微信公众号适配器设置");
// src/mode.ts
/**
* The single `text` mode of the official-account adapter.
*
* A 客服消息 text body is the whole platform surface this adapter implements, so the mode renders every element
* down to one string (`text` / `p` / `br` natively, everything else through the core fallback), splits it into
* bodies the API accepts, and addresses each body to the follower of the target chat.
*
* @module @deepseek-ai/cordis-plugin-im-adapter-wechat/mode
*/
/**
* Split a long answer into bodies the API accepts.
*
* WeChat rejects a text over its own limit with 45002 rather than truncating, and that limit is **bytes**, not
* characters: the 客服消息 text caps at 2048 UTF-8 bytes, so 683 汉字 already fill it. Two budgets therefore apply —
* the character window from the config and the byte window measured against the API (1900 by default, leaving slack).
* Cuts prefer line boundaries; a line longer than the budget is cut between characters, never inside one.
*
* @param text - Whole answer.
* @param limit - Characters one 客服消息 may carry.
* @param byteLimit - UTF-8 bytes one 客服消息 may carry.
* @returns One or more non-empty chunks in reading order.
*/
function chunkText(text, limit, byteLimit = Number.POSITIVE_INFINITY) {
	const fits = (chunk) => chunk.length <= limit && Buffer.byteLength(chunk) <= byteLimit;
	if (fits(text)) return [text];
	const pieces = [];
	for (const line of text.split("\n")) {
		if (fits(line)) {
			pieces.push(line);
			continue;
		}
		let buf = "";
		for (const char of line) {
			if (buf && !fits(buf + char)) {
				pieces.push(buf);
				buf = "";
			}
			buf += char;
		}
		if (buf) pieces.push(buf);
	}
	const chunks = [];
	let cur = "";
	for (const piece of pieces) {
		const candidate = cur ? `${cur}\n${piece}` : piece;
		if (cur && !fits(candidate)) {
			chunks.push(cur);
			cur = piece;
		} else cur = candidate;
	}
	if (cur) chunks.push(cur);
	return chunks;
}
/**
* The `touser` of one body, derived from the addressed chat (`user:<openid>`).
*
* @param target - Destination of the publication.
* @returns A one-field object, empty when the chat id carries no openid.
*/
function recipientOf(target) {
	const openid = target.chat.id.replace(/^user:/, "");
	return openid ? { touser: openid } : {};
}
/** Cut a string at a UTF-8 byte budget, never inside a character. */
function cutToBytes(text, limit) {
	let out = "";
	let bytes = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char);
		if (bytes + size > limit) break;
		out += char;
		bytes += size;
	}
	return out;
}
/**
* Build the `text` mode.
*
* @param config - Adapter configuration; `textLimit`/`textBytes`/`maxParts` shape the mode.
* @returns The mode the bot declares as `modes.text`.
*/
function createTextMode(config) {
	const elements = new ElementRegistry().register("text", (el) => el.attrs.content ?? "").register("p", (el, ctx) => `\n${ctx.render(el.children).join("")}`).register("br", () => "\n");
	return defineMode()({
		id: "text",
		elements,
		limits: {
			"limit.text.chars": config.textLimit,
			"limit.update.count": 0
		},
		assemble: (nodes) => {
			const text = nodes.join("").replace(/\n{3,}/g, "\n\n").trim();
			if (!text) return [];
			const parts = chunkText(text, config.textLimit, config.textBytes);
			if (parts.length <= config.maxParts) return parts;
			const note = `\n（这条回复过长，后面 ${parts.length - config.maxParts} 段已省略）`;
			const head = parts.slice(0, config.maxParts - 1);
			const tail = cutToBytes(parts.slice(config.maxParts - 1).join("\n"), Math.max(0, config.textBytes - Buffer.byteLength(note)));
			return [...head, `${tail}${note}`];
		},
		serialize: (msg, ctx) => ({
			...recipientOf(ctx.target),
			msgtype: "text",
			text: { content: msg.draft }
		})
	});
}
// src/xml.ts
/**
* Callback-envelope helpers of the official-account adapter: WeChat's signature rule and its flat XML bodies.
*
* WeChat posts a flat `<xml>` document (every field a CDATA or plain child) and signs the callback query with
* `sha1(sorted(token, timestamp, nonce))`. Both are protocol facts, so they live outside the bot class and are
* testable without a server.
*
* @module @deepseek-ai/cordis-plugin-im-adapter-wechat/xml
*/
/**
* Signature WeChat computes for a callback.
*
* @param token - Token configured in 公众号后台 → 设置与开发 → 基本配置 → 服务器配置.
* @param timestamp - `timestamp` query parameter of the callback.
* @param nonce - `nonce` query parameter of the callback.
* @returns Lowercase hex sha1 of the three values sorted lexicographically and concatenated.
*/
function signatureOf(token, timestamp, nonce) {
	return createHash("sha1").update([
		token,
		timestamp,
		nonce
	].sort().join("")).digest("hex");
}
/**
* Read one element out of the callback XML.
*
* WeChat wraps free text in `<![CDATA[…]]>` and leaves numbers and enumerations plain, so both shapes are read;
* the CDATA form is tried first because a plain body never contains it.
*
* @param xml - Callback envelope.
* @param tag - Element name, e.g. `FromUserName`.
* @returns The element's text, or `undefined` when the envelope does not carry it.
*/
function readXml(xml, tag) {
	const cdataText = new RegExp(`<${tag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`).exec(xml)?.[1];
	if (cdataText !== void 0) return cdataText;
	const plainText = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1];
	return plainText === void 0 ? void 0 : plainText.trim();
}
// src/bot.ts
/**
* The official-account adapter shell: callback intake, token cache, the 客服消息 send path and error classification.
*
* Personal WeChat has no bot API. It reaches this adapter through a 公众号 (a 测试号 is enough for personal use):
* the follower sends a text message, WeChat posts the XML envelope to the callback listener, and the agent answers
* through `cgi-bin/message/custom/send`, which keeps the 48-hour service window every follower conversation has.
*
* Scope: text. Inbound media becomes a placeholder for the agent (voice uses its `Recognition` text, an image its
* URL); outbound media is rejected, because it would need the temporary-media upload API.
*
* @module @deepseek-ai/cordis-plugin-im-adapter-wechat/bot
*/
/** Attempts one outbound part gets when the network drops it; a lost request was never published. */
const SEND_ATTEMPTS = 3;
/** Wait before the second and third attempt, in milliseconds. */
const RETRY_BACKOFF_MS = [400, 1200];
/**
* Wait, but wake up early when the publication is cancelled.
*
* @param ms - Milliseconds to wait.
* @param signal - Aborts the wait.
*/
function sleep(ms, signal) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		}, { once: true });
	});
}
/** Narrow an unknown JSON answer to an object without asserting a shape. */
function isRecord(value) {
	return typeof value === "object" && value !== null;
}
/**
* Build the request body of one text part, keeping only fields the API accepts.
*
* @param payload - Body the mode serialized.
* @param fallback - `touser` used when the payload names none (the addressed chat).
* @returns A body with `msgtype: 'text'` and the characters to send.
*/
function textPayloadOf(payload, fallback) {
	const body = {
		msgtype: "text",
		text: { content: "" }
	};
	if (isRecord(payload)) {
		if (typeof payload.touser === "string" && payload.touser) body.touser = payload.touser;
		const text = payload.text;
		if (isRecord(text) && typeof text.content === "string") body.text.content = text.content;
	}
	const touser = body.touser ?? fallback;
	if (touser) body.touser = touser;
	return body;
}
/**
* One official account bound to the IM host.
*
* Bot id is `wechat:<appId>`; a chat is one follower, addressed as `user:<openid>`. The bot is online as soon as the
* callback listener is bound — WeChat only ever calls in, so there is no session to open.
*/
var WechatBot = class WechatBot extends Adapter {
	/** Services this adapter needs: the host's `satori` (inherited from `Bot`) plus the shared `http` client. */
	static inject = ["satori", "http"];
	/** The Schemastery schema, so the loader validates a YAML row before the adapter mounts. */
	static Config = Config;
	_modes;
	_server;
	_token;
	/** Outbound parts already sent per follower inside the current 48 h window. */
	_sent = /* @__PURE__ */ new Map();
	/** The window the platform allows: one user message buys five 客服消息 for 48 hours. */
	static QUOTA_WINDOW_MS = 1728e5;
	constructor(ctx, config) {
		super(ctx, config, {
			id: `wechat:${config.appId}`,
			platform: "wechat"
		});
		this.selfId = config.appId;
	}
	/** The `text` mode, built on first use. */
	get modes() {
		return this._modes ??= { text: createTextMode(this.config) };
	}
	get modeOrder() {
		return ["text"];
	}
	/** Text only for now: media would need the temporary-media upload API. */
	async upload(_ref, _scope, _ctx) {
		throw new PlatformError("limit", "wechat: outbound media is not implemented", { code: "no-media" });
	}
	/**
	* Append one JSON line to the optional trace file.
	*
	* A desktop host buffers its stderr and only writes it on a crash, so nothing the adapter logs is visible while
	* it runs. `logFile` is the one channel that answers "did my message arrive, and what did the API say".
	*
	* @param event - Fields of the line; `event` names the kind.
	*/
	trace(event) {
		const file = this.config.logFile;
		if (!file) return;
		try {
			mkdirSync(dirname(file), { recursive: true });
			appendFileSync(file, `${(/* @__PURE__ */ new Date()).toISOString()} ${JSON.stringify(event)}\n`);
		} catch {}
	}
	resourceScope(target, _kind) {
		return target.chat.id;
	}
	classify(error) {
		if (PlatformError.is(error)) return error;
		const code = isRecord(error) && typeof error.code === "number" ? error.code : void 0;
		const message = isRecord(error) && typeof error.message === "string" ? error.message : String(error);
		const init = { cause: error };
		if (code !== void 0) init.code = code;
		return new PlatformError("retryable", message, init);
	}
	/**
	* Cached `access_token`, refreshed shortly before its two-hour expiry.
	*
	* @param signal - Aborts the token request of a cancelled publication.
	* @returns The token every `cgi-bin` call carries.
	*/
	async accessToken(signal) {
		const now = Date.now();
		if (this._token && this._token.until > now) return this._token.value;
		const query = new URLSearchParams({
			grant_type: "client_credential",
			appid: this.config.appId,
			secret: this.config.appSecret
		});
		const url = `${this.config.apiBase}/cgi-bin/token?${query.toString()}`;
		const init = {};
		if (signal) init.signal = signal;
		const answer = await (await this.ctx.http(url, init)).json();
		if (!answer.access_token) {
			const init = { published: "no" };
			if (answer.errcode !== void 0) init.code = answer.errcode;
			throw new PlatformError("permission", `wechat: token refused (${answer.errcode ?? "?"} ${answer.errmsg ?? ""})`, init);
		}
		const lifetime = Math.max(60, (answer.expires_in ?? 7200) - 300) * 1e3;
		this._token = {
			value: answer.access_token,
			until: now + lifetime
		};
		this.trace({
			event: "token",
			expiresIn: answer.expires_in ?? 7200
		});
		return answer.access_token;
	}
	/**
	* Send one part, retrying a dropped request.
	*
	* The callback is acknowledged before the agent turn, so nothing replays a lost send for us: a `fetch failed`
	* that leaves the receipt `uncertain` is retried here, because the request never reached WeChat. A platform
	* refusal (44004, 45015 …) is final, except a stale token (40001/42001) — the cache is already dropped, so the
	* next attempt carries a fresh one.
	*/
	async sendPayload(payload, target, ctx) {
		let last;
		for (let attempt = 0; attempt < SEND_ATTEMPTS; attempt++) {
			if (ctx.options.signal?.aborted) break;
			if (attempt > 0) await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? RETRY_BACKOFF_MS.at(-1), ctx.options.signal);
			if (ctx.options.signal?.aborted) break;
			try {
				return await this.sendOnce(payload, target, ctx);
			} catch (error) {
				last = error;
				const stale = PlatformError.is(error) && (error.code === 40001 || error.code === 42001);
				if (PlatformError.is(error) && !stale || ctx.options.signal?.aborted) break;
				this.trace({
					event: "retry",
					attempt: attempt + 1,
					error: String(error?.message ?? error)
				});
			}
		}
		if (last instanceof Error) throw last;
		throw new PlatformError("retryable", "wechat: send cancelled", { published: "no" });
	}
	/** Give back the slot of a part the platform refused for a reason other than quota. */
	refundQuota(touser) {
		if (!touser) return;
		const entry = this._sent.get(touser);
		if (entry && entry.used > 0) entry.used -= 1;
	}
	consumeQuota(touser, maxParts) {
		if (!touser) return;
		const now = Date.now();
		let entry = this._sent.get(touser);
		if (!entry || now - entry.since > WechatBot.QUOTA_WINDOW_MS) {
			entry = {
				used: 0,
				since: now
			};
			this._sent.set(touser, entry);
		}
		if (entry.used >= maxParts) {
			this.trace({
				event: "quota-exhausted",
				touser,
				used: entry.used,
				maxParts
			});
			throw new PlatformError("permission", "wechat: quota exhausted (5 per 48 h)", {
				code: 45047,
				published: "no"
			});
		}
		entry.used += 1;
	}
	/** One attempt: token, `cgi-bin/message/custom/send`, answer classification. */
	async sendOnce(payload, target, ctx) {
		const body = textPayloadOf(payload, recipientOf(target).touser);
		this.consumeQuota(body.touser, this.config.maxParts);
		const token = await this.accessToken(ctx.options.signal);
		const url = `${this.config.apiBase}/cgi-bin/message/custom/send?access_token=${encodeURIComponent(token)}`;
		const init = {
			method: "POST",
			data: body
		};
		if (ctx.options.signal) init.signal = ctx.options.signal;
		const answer = await (await this.ctx.http(url, init)).json();
		if (answer.errcode) {
			if (answer.errcode !== 45047) this.refundQuota(body.touser);
			if (answer.errcode === 40001 || answer.errcode === 42001) this._token = void 0;
			this.trace({
				event: "refused",
				code: answer.errcode,
				errmsg: answer.errmsg ?? "",
				touser: body.touser,
				chars: body.text.content.length,
				bytes: Buffer.byteLength(body.text.content)
			});
			throw new PlatformError(answer.errcode === 45015 || answer.errcode === 45047 ? "permission" : "retryable", `wechat: send refused (${answer.errcode} ${answer.errmsg ?? ""})`, {
				code: answer.errcode,
				published: "no"
			});
		}
		this.trace({
			event: "sent",
			touser: body.touser,
			chars: body.text.content.length,
			bytes: Buffer.byteLength(body.text.content),
			msgid: answer.msgid
		});
		return {
			id: String(answer.msgid ?? ""),
			kind: "message",
			time: Date.now(),
			raw: answer
		};
	}
	/**
	* Turn one callback envelope into the session the IM host admits.
	*
	* @param xml - Envelope posted by WeChat.
	* @param now - Clock of the message id fallback; injected by tests.
	* @returns The session, or `undefined` when the envelope names no sender.
	*/
	sessionOf(xml, now = Date.now()) {
		const from = readXml(xml, "FromUserName");
		if (!from) return void 0;
		const type = readXml(xml, "MsgType") ?? "unknown";
		const msgId = readXml(xml, "MsgId") ?? `${from}:${now}`;
		const created = Number(readXml(xml, "CreateTime") ?? Math.floor(now / 1e3)) * 1e3;
		const nodes = [];
		if (type === "text") nodes.push(h.text(readXml(xml, "Content") ?? ""));
		else if (type === "voice") nodes.push(h.text(readXml(xml, "Recognition") || "[语音]"));
		else if (type === "image") nodes.push(h.text(`[图片] ${readXml(xml, "PicUrl") ?? ""}`));
		else if (type === "event") nodes.push(h.text(`[事件] ${readXml(xml, "Event") ?? ""}`));
		else nodes.push(h.text(`[${type}]`));
		const message = {
			id: msgId,
			chat: {
				id: `user:${from}`,
				type: "direct"
			},
			sender: { id: from },
			content: normalize(nodes),
			mentions: {
				self: true,
				all: false,
				users: []
			},
			time: created,
			referrer: { msgId },
			raw: xml
		};
		return this.session({
			type: "message",
			id: msgId,
			timestamp: created,
			message
		});
	}
	/** Admit one callback envelope; a redelivery of the same message is dropped by the intake dedupe key. */
	async accept(xml) {
		const session = this.sessionOf(xml);
		if (!session) return;
		const openid = session.message?.chat.id.replace(/^user:/, "");
		if (openid) this._sent.set(openid, {
			used: 0,
			since: Date.now()
		});
		this.trace({
			event: "inbound",
			chat: session.message?.chat.id,
			type: readXml(xml, "MsgType"),
			msgId: session.event.id
		});
		await this.receive(session);
	}
	/**
	* The listener URL as bound, with the port the OS actually assigned (`port: 0` resolves here).
	*
	* @returns URL a 公众号后台 entry can point at (behind the tunnel that terminates TLS).
	*/
	callbackUrl() {
		const address = this._server?.address();
		if (!address || typeof address === "string") return void 0;
		return `http://${this.config.host}:${address.port}${this.config.path}`;
	}
	async connect() {
		const { host, port, path, token } = this.config;
		if (!token) {
			this.ctx.logger.warn("wechat: Token 未配置，回调服务未启动（Token 是公众号后台“接口配置信息”里的那一串）");
			return;
		}
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://localhost");
			if (url.pathname !== path) {
				res.writeHead(404).end();
				return;
			}
			const signature = url.searchParams.get("signature") ?? "";
			const timestamp = url.searchParams.get("timestamp") ?? "";
			const nonce = url.searchParams.get("nonce") ?? "";
			if (signatureOf(token, timestamp, nonce) !== signature) {
				res.writeHead(403).end("bad signature");
				return;
			}
			if (req.method === "GET") {
				res.writeHead(200, { "content-type": "text/plain" }).end(url.searchParams.get("echostr") ?? "");
				return;
			}
			let body = "";
			req.on("data", (part) => {
				body += part.toString();
			});
			req.on("end", () => {
				res.writeHead(200, { "content-type": "text/plain" }).end("success");
				setImmediate(() => {
					this.accept(body).catch((error) => {
						this.trace({
							event: "inbound-error",
							error: String(error?.message ?? error)
						});
						this.ctx.logger.warn("wechat: inbound failed", error);
					});
				});
			});
		});
		this._server = server;
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, host, () => resolve());
		});
		this.ctx.logger.info("wechat(%s): callback listening on %s", this.config.appId, this.callbackUrl());
		this.trace({
			event: "listen",
			url: this.callbackUrl(),
			appId: this.config.appId
		});
		this.online();
	}
	async disconnect() {
		const server = this._server;
		this._server = void 0;
		if (server) await new Promise((resolve) => server.close(() => resolve()));
	}
};
// src/index.ts
/**
* WeChat official-account adapter: callback intake of follower messages and 客服消息 answers.
*
* @module @deepseek-ai/cordis-plugin-im-adapter-wechat
*/
var src_default = WechatBot;
export { Config, DEFAULT_API_BASE, DEFAULT_CALLBACK_PATH, DEFAULT_CALLBACK_PORT, WechatBot, chunkText, createTextMode, src_default as default, readXml, recipientOf, signatureOf };

//# sourceMappingURL=index.js.map