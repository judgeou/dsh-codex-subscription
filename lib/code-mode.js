import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mkdir, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createZstdDecompress } from "node:zlib";
import { Duplex } from "node:stream";
import { connect } from "node:http2";
import protobuf from "protobufjs";
import { pipeline } from "node:stream/promises";
//#region src/code-mode-binary.js
const release = {
	version: "0.179.0",
	archive: "6a8fa15040cb4c8c1b407fcd8661608f59e89f43254057dfe38579155b476958",
	executable: "99dda69333934211bbe36af14bd281dfd9627f82926bb383dd48d40758217cfa"
};
async function verified(path, expected) {
	const hash = createHash("sha256");
	try {
		for await (const chunk of createReadStream(path)) hash.update(chunk);
		return hash.digest("hex") === expected;
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
function codeModeCache(root, pin = release, download = fetch) {
	const dir = join(root, "dsh-codex-subscription", "code-mode", pin.version);
	const binary = join(dir, "codex-code-mode-host.exe");
	const url = `https://github.com/openai/codex/releases/download/rust-v${pin.version}/codex-code-mode-host-x86_64-pc-windows-msvc.exe.zst`;
	let pending;
	async function resolve() {
		if (await verified(binary, pin.executable)) return binary;
		await mkdir(dir, { recursive: true });
		const temporary = binary + "." + randomUUID() + ".tmp";
		try {
			const response = await download(url, {
				signal: AbortSignal.timeout(75e3),
				credentials: "omit"
			});
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw Error("GitHub HTTP " + response.status);
			}
			const hash = createHash("sha256");
			const chunks = [];
			let bytes = 0;
			for await (const chunk of response.body) {
				bytes += chunk.byteLength;
				if (bytes > 32 * 1024 * 1024) throw Error("Code Mode archive exceeds 32 MiB");
				hash.update(chunk);
				chunks.push(chunk);
			}
			if (hash.digest("hex") !== pin.archive) throw Error("Code Mode archive SHA-256 mismatch");
			await pipeline(chunks, createZstdDecompress(), createWriteStream(temporary, {
				flags: "wx",
				mode: 448
			}));
			if (!await verified(temporary, pin.executable)) throw Error("Code Mode host SHA-256 mismatch");
			try {
				await rename(temporary, binary);
			} catch (error) {
				if (!await verified(binary, pin.executable)) throw error;
			}
			return binary;
		} catch (error) {
			throw Error(`Cannot install Code Mode v${pin.version}: ${error.message}. Retry or place the official executable at ${binary}`, { cause: error });
		} finally {
			await rm(temporary, { force: true });
		}
	}
	return {
		binary,
		ensure: () => pending ??= resolve().finally(() => {
			pending = void 0;
		})
	};
}
const codeModeHost = codeModeCache(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"));
//#endregion
//#region src/code-mode-host.js
const assets = new URL("../native/code-mode/", import.meta.url);
const api = protobuf.loadSync(fileURLToPath(new URL("upstream/codex.code_mode.v1.proto", assets))).lookupService("codex.code_mode.v1.CodeModeHost");
var Transport = class {
	constructor(binary) {
		const child = this.child = spawn(binary, ["--listen", "grpc+stdio://"], {
			windowsHide: true,
			stdio: [
				"pipe",
				"pipe",
				"ignore"
			],
			cwd: fileURLToPath(assets),
			env: {
				SystemRoot: process.env.SystemRoot,
				TEMP: process.env.TEMP,
				TMP: process.env.TMP
			}
		});
		this.exited = new Promise((resolve) => child.once("close", resolve));
		const io = Duplex.from({
			readable: child.stdout,
			writable: child.stdin
		});
		this.h2 = connect("http://localhost", { createConnection: () => io });
		for (const stream of [
			child,
			io,
			this.h2
		]) stream.on("error", (err) => this.close(err));
		child.once("exit", (code) => this.close(Error(`Code Mode host exited (${code})`)));
	}
	close(error = Error("Code Mode session closed")) {
		if (!this.error) {
			this.error = error;
			this.h2.destroy();
			if (this.child.exitCode === null) this.child.kill();
		}
		return this.exited;
	}
	async rpc(name, data, receive, ready) {
		if (this.error) throw this.error;
		const method = api.methods[name].resolve();
		const body = method.resolvedRequestType.encode(data).finish();
		const prefix = Buffer.alloc(5);
		prefix.writeUInt32BE(body.length, 1);
		const stream = this.h2.request({
			":method": "POST",
			":path": `/${api.fullName.slice(1)}/${name}`,
			"content-type": "application/grpc",
			te: "trailers"
		});
		let status, message, last;
		function headers(h) {
			if (h["grpc-status"] !== void 0) {
				status = Number(h["grpc-status"]);
				message = h["grpc-message"];
			} else ready?.();
		}
		stream.on("response", headers).on("trailers", headers);
		stream.end(Buffer.concat([prefix, body]));
		let frame, used = 0;
		const header = Buffer.alloc(5);
		for await (const chunk of stream) for (let offset = 0; offset < chunk.length;) {
			const target = frame ?? header;
			const copied = chunk.copy(target, used, offset);
			offset += copied;
			used += copied;
			if (used !== target.length) continue;
			used = 0;
			if (!frame) {
				const size = header.readUInt32BE(1);
				if (header[0] !== 0 || size > 128 * 1024 * 1024) throw Error("Invalid Code Mode frame");
				frame = Buffer.allocUnsafe(size);
				if (size) continue;
			}
			last = method.resolvedResponseType.decode(frame);
			frame = void 0;
			receive?.(last);
		}
		if (status !== 0 || frame || used) throw this.error ?? Object.assign(Error(`${name}: ${message ?? "incomplete response"}`), { status });
		return last;
	}
};
function parseExec(code) {
	const [line] = code.split("\n", 1);
	const match = /^\s*\/\/ @exec:(.*)$/.exec(line.replace(/\r$/, ""));
	const source = match ? code.slice(line.length + 1) : code;
	if (!source.trim()) throw Error("exec requires JavaScript source");
	const args = match ? JSON.parse(match[1]) : {};
	if (!args || Array.isArray(args) || typeof args !== "object" || Object.keys(args).some((k) => !["yield_time_ms", "max_output_tokens"].includes(k))) throw Error("Invalid @exec pragma");
	return {
		source,
		yieldTimeMs: limit(args.yield_time_ms, 6e4),
		maxOutputTokens: limit(args.max_output_tokens, 1e5)
	};
}
function limit(value = 1e4, cap) {
	if (!Number.isSafeInteger(value) || value < 0) throw Error("Expected a non-negative integer");
	return Math.min(value, cap);
}
var CodeMode = class {
	cells = /* @__PURE__ */ new Map();
	executions = /* @__PURE__ */ new Map();
	constructor() {
		this.ready = codeModeHost.ensure().then((binary) => {
			if (this.error) throw this.error;
			this.transport = new Transport(binary);
			return this.subscribe();
		}).catch((error) => {
			this.error = error;
			throw error;
		});
		this.ready.catch(() => {});
	}
	subscribe() {
		const opened = Promise.withResolvers();
		const subscribed = Promise.withResolvers();
		const fail = (error) => {
			this.close(error);
			opened.reject(error);
			subscribed.reject(error);
		};
		const listen = (method, request, onEvent, ready) => {
			this.transport.rpc(method, request, onEvent, ready).then(() => fail(Error(`${method} closed`)), fail);
		};
		listen("OpenSession", {
			outputTruncation: 2,
			maxPendingDelegateCalls: 128,
			cellExecutionLimits: {
				maxHeapSizeBytes: 256 * 1024 * 1024,
				maxYieldTimeMs: 6e4
			}
		}, (event) => {
			if (event.opened) {
				this.sessionId = event.opened.sessionId;
				opened.resolve();
				listen("SubscribeToToolCalls", { sessionId: this.sessionId }, (call) => {
					const cell = this.executions.get(call.executionId);
					if (!cell || cell.cancelled.delete(call.invocationId)) return;
					if (cell.dispatch) cell.dispatch(call);
					else cell.queue.push(call);
				}, subscribed.resolve);
			}
			if (event.toolCallCancelled) for (const cell of this.executions.values()) cell.cancelled.add(event.toolCallCancelled.invocationId);
			if (event.notification) {
				const { executionId, notificationId, text } = event.notification;
				const cell = this.executions.get(executionId);
				if (cell && cell.notes.length < 128) cell.notes.push(text.slice(0, 8192));
				this.rpc("AcknowledgeNotification", { notificationId }).catch((err) => {
					if (err.status !== 5) fail(err);
				});
			}
		});
		return Promise.all([opened.promise, subscribed.promise]);
	}
	close(error = Error("Code Mode session closed")) {
		this.error ??= error;
		for (const cell of this.cells.values()) clearTimeout(cell.expiry);
		return this.transport?.close(error) ?? this.ready.catch(() => this.transport?.exited);
	}
	rpc(name, data, receive) {
		return this.transport.rpc(name, {
			sessionId: this.sessionId,
			...data
		}, receive);
	}
	async delegate(call, invoke) {
		const { invocationId, toolName, inputJson } = call;
		let result;
		try {
			const value = await invoke(toolName.name, inputJson?.length ? JSON.parse(inputJson.toString()) : {});
			result = { succeeded: { outputJson: Buffer.from(JSON.stringify(value ?? null)) } };
		} catch (error) {
			result = { failed: { message: String(error.message ?? error) } };
		}
		try {
			await this.rpc("CompleteToolCall", {
				invocationId,
				...result
			});
		} catch (error) {
			if (error.status !== 5) this.close(error);
		}
	}
	async observe(args, catalog, invoke, signal, callId = randomUUID()) {
		signal?.throwIfAborted();
		const started = performance.now();
		const cancel = () => this.close(signal.reason);
		signal?.addEventListener("abort", cancel, { once: true });
		const timer = setTimeout(() => this.close(Error("Code Mode transport timed out")), 9e4);
		timer.unref();
		try {
			await this.ready;
			const fresh = typeof args.code === "string";
			const request = fresh ? parseExec(args.code) : {
				cellId: args.cell_id,
				maxOutputTokens: limit(args.max_tokens, 1e5),
				yieldTimeMs: limit(args.yield_time_ms, 6e4)
			};
			if (fresh && this.cells.size >= 16) throw Error("Collect or terminate a running cell before starting another");
			const cell = fresh ? {
				id: randomUUID(),
				queue: [],
				cancelled: /* @__PURE__ */ new Set(),
				notes: []
			} : this.cells.get(args.cell_id);
			if (!cell) throw Error(`Unknown or completed cell ID ${args.cell_id}`);
			if (cell.dispatch) throw Error("Another wait is active for this cell");
			clearTimeout(cell.expiry);
			this.executions.set(cell.id, cell);
			const inflight = /* @__PURE__ */ new Set();
			cell.dispatch = (call) => {
				if (args.terminate || cell.cancelled.delete(call.invocationId)) return;
				const task = this.delegate(call, invoke).finally(() => inflight.delete(task));
				inflight.add(task);
			};
			let outcome;
			try {
				for (const call of cell.queue.splice(0)) cell.dispatch(call);
				if (fresh) outcome = (await this.rpc("Execute", {
					...request,
					executionId: cell.id,
					toolCallId: callId,
					enabledTools: catalog
				})).outcome;
				else {
					const result = await this.rpc(args.terminate ? "Terminate" : "Wait", {
						...request,
						waitId: randomUUID()
					});
					outcome = result.liveCell ?? result.missingCell;
				}
				if (!outcome) throw Error("No execution outcome");
			} finally {
				cell.dispatch = void 0;
				if (outcome?.yielded) {
					this.cells.set(outcome.cellId, cell);
					cell.expiry = setTimeout(() => {
						this.cells.delete(outcome.cellId);
						this.executions.delete(cell.id);
						this.rpc("Terminate", { cellId: outcome.cellId }).catch((err) => this.close(err));
					}, 6e5).unref();
				} else {
					this.cells.delete(args.cell_id);
					this.executions.delete(cell.id);
				}
				if (outcome?.yielded) {
					clearTimeout(timer);
					await Promise.all(inflight);
				}
			}
			return [
				{ text: { text: `${outcome.yielded ? `Script running with cell ID ${outcome.cellId}` : outcome.terminated ? "Script terminated" : outcome.completed?.errorText ? "Script failed" : "Script completed"}\nWall time ${((performance.now() - started) / 1e3).toFixed(1)} seconds\nOutput:\n` } },
				...cell.notes.splice(0).map((text) => ({ text: { text } })),
				...outcome.contentItems
			];
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
		}
	}
};
//#endregion
//#region src/code-mode-catalog.js
function ts(node, depth = 0) {
	if (!node || depth > 7) return "unknown";
	if (node.enum) return node.enum.map((x) => JSON.stringify(x)).join(" | ");
	if ("const" in node) return JSON.stringify(node.const);
	if (node.oneOf || node.anyOf) return (node.oneOf ?? node.anyOf).map((x) => ts(x, depth + 1)).join(" | ");
	if (node.type === "object") return "{ " + Object.entries(node.properties ?? {}).map(([key, value]) => `${JSON.stringify(key)}${node.required?.includes(key) ? "" : "?"}: ${ts(value, depth + 1)}`).join("; ") + " }";
	if (node.type === "array") return `Array<${ts(node.items, depth + 1)}>`;
	return node.type === "integer" ? "number" : node.type ?? "unknown";
}
function buildCatalog(definitions) {
	const tools = /* @__PURE__ */ new Map();
	const add = (target, name, args, result, description, kind = 1) => {
		const signature = `declare const tools: { ${name}(${args}): Promise<${result}>; };`;
		tools.set(name, {
			target,
			spec: {
				name,
				toolName: { name },
				description,
				signature,
				kind
			}
		});
	};
	for (const tool of definitions) {
		const key = tool.name;
		switch (key) {
			case "pwsh": {
				const result = "{ wall_time_seconds: number; exit_code?: number; job_id?: string; original_token_count?: number; output: string }";
				const common = "workdir?: string; max_output_tokens?: number; sandbox_permissions?: \"use_default\" | \"workspace-write\" | \"danger-full-access\"; justification?: string";
				add(key, "shell_command", `args: { command: string; timeout_ms?: number; ${common} }`, result, "Run PowerShell in the session workspace. Verify paths before deleting or moving. Use job_output for a returned job_id. Permission changes require approval; do not work around denials.");
				add(key, "exec_command", `args: { cmd: string; yield_time_ms?: number; ${common} }`, result, "Run PowerShell in the session workspace. Verify paths before deleting or moving. Use job_output for a returned job_id. Permission changes require approval; do not work around denials. Noninteractive, no PTY.");
				break;
			}
			case "apply_patch":
				add(key, key, "input: string", "{}", "Edit files with a raw *** Begin Patch / *** End Patch string. Use *** Add File:, *** Update File: (with @@ hunks), *** Delete File:, or *** Move to:. Use workspace-relative paths. Read existing files with tools.read before editing.", 2);
				break;
			case "read_image":
				add(key, "view_image", "args: { path: string; detail?: \"original\" }", "{ image_url: string; detail: \"high\" | \"original\" }", "View a local image. Use image(await tools.view_image({path})).");
				break;
			case "todo_write":
				add(key, "update_plan", "args: { explanation?: string; plan: { step: string; status: \"pending\" | \"in_progress\" | \"completed\" }[] }", "{}", "Update the whole task plan. Keep at most one step in progress.");
				break;
			case "exec":
			case "wait":
			case "run_code": break;
			default: {
				const name = key.replace(/[^a-zA-Z0-9_$]/g, "_");
				if (!tools.has(name)) add(key, name, "args: " + ts(tool.parameters), ts(tool.output?.schema), tool.description);
			}
		}
	}
	return tools;
}
function shellOutput(text, limit) {
	const bytes = Buffer.byteLength(text);
	const original_token_count = Math.ceil(bytes / 4);
	if (limit == null || original_token_count <= limit) return {
		original_token_count,
		output: text
	};
	const data = Buffer.from(text);
	let left = limit * 2, right = bytes - left;
	while ((data[left] & 192) === 128) left--;
	while ((data[right] & 192) === 128) right++;
	const lines = text.split("\n").length - Number(text.endsWith("\n"));
	const marker = `…${original_token_count - limit} tokens truncated…`;
	return {
		original_token_count,
		output: `Warning: truncated output (original token count: ${original_token_count})\nTotal output lines: ${lines}\n\n` + data.toString("utf8", 0, left) + marker + data.toString("utf8", right)
	};
}
async function dispatch(tools, functions, attachments, name, input, signal) {
	const target = tools.get(name)?.target;
	if (!target || !Object.hasOwn(functions, target)) throw Error(`Tool unavailable: ${name}`);
	const call = functions[target];
	if (target === "pwsh") {
		const { cmd, command, workdir, timeout_ms, yield_time_ms, max_output_tokens, sandbox_permissions, justification } = input;
		if (input.tty || input.login || input.shell && !/^(pwsh|powershell)(\.exe)?$/i.test(input.shell) || input.environment_id || input.additional_permissions) throw Error("Only noninteractive PowerShell without profiles in the current workspace is available");
		const script = command ?? cmd;
		if (typeof script !== "string") throw Error("Expected a PowerShell command");
		if (max_output_tokens != null && (!Number.isSafeInteger(max_output_tokens) || max_output_tokens < 0)) throw Error("max_output_tokens must be a non-negative integer");
		const args = {
			command: script,
			description: input.description || script.trim().split(/\r?\n/)[0].slice(0, 90)
		};
		if (workdir != null) args.workdir = workdir;
		args.timeoutMs = Math.min(3e4, Math.max(1e4, timeout_ms ?? yield_time_ms ?? 1e4));
		if (sandbox_permissions && sandbox_permissions !== "use_default") {
			if (!["workspace-write", "danger-full-access"].includes(sandbox_permissions)) throw Error("Specify a supported permission level with justification");
			Object.assign(args, {
				sandbox_permissions,
				justification: justification ?? ""
			});
		}
		const start = performance.now();
		const raw = await call(args);
		const value = raw.value ?? raw;
		const result = { wall_time_seconds: Math.round((performance.now() - start) * 1e6) / 1e9 };
		if (value.exitCode != null) result.exit_code = value.exitCode;
		if (value.jobId) result.job_id = value.jobId;
		if (value.kind === "promoted") return {
			...result,
			...shellOutput(value.output, max_output_tokens)
		};
		if (value.kind === "foreground" && !value.sandbox?.denied && !value.sandbox?.runnerFailed && !value.timedOut && !value.aborted && !value.stopped && !value.signal && !value.stdout.truncated && !value.stderr.truncated) {
			const text = [value.stdout.text, value.stderr.text].filter(Boolean).join("\n");
			return {
				...result,
				...shellOutput(text, max_output_tokens)
			};
		}
		return {
			...result,
			output: raw.text ?? JSON.stringify(value)
		};
	}
	if (target === "apply_patch") {
		await call({ input });
		return {};
	}
	if (target === "todo_write") {
		await call({ todos: input.plan.map(({ step, status }) => ({
			content: step,
			status
		})) });
		return {};
	}
	if (target === "read_image") {
		const image = await call({ file_path: input.path });
		const { data, ref } = await attachments.readImage(image.attachment, signal);
		return {
			image_url: `data:${ref.mediaType};base64,${Buffer.from(data).toString("base64")}`,
			detail: input.detail === "original" && !ref.originalDimensions ? "original" : "high"
		};
	}
	const response = await call(input);
	return response?.constructor?.name === "PtcInspectableValue" || response && Object.hasOwn(response, "value") && typeof response.text === "string" && Object.getPrototypeOf(response) !== Object.prototype ? response.value : response;
}
//#endregion
//#region src/code-mode.js
const name = "codex-mode";
const inject = [
	"profileContext",
	"tools",
	"systemPrompt",
	"workingDirectory",
	"sandboxPolicy",
	"attachments",
	"fs",
	"agents"
];
const template = readFileSync(new URL("../native/code-mode/upstream/astra.md", import.meta.url), "utf8").replace("an agent based on GPT-6", "a coding agent").replace(", but you will still see all prior user requests", "").replace(/^For user-facing questions,.+$/m, "For necessary clarification use tools.ask_user_question when available. Group related questions, prefer specific choices, and do not infer permission from a skipped answer.").replace(/# Using skills[\s\S]*?# Plugins and Apps/, "# Using skills\n\nLoad applicable skills from the session catalog with tools.skill({name}) before following their instructions. Resolve relative resources from each skill’s directory.\n\n# Plugins and Apps").replace(" Skills provided by plugins are prefixed with `plugin_name:` in the skills list.", "");
const description = `Run JavaScript code to orchestrate/compose tool calls. Each exec evaluates code as an async module in a fresh V8 isolate. No Node, console, filesystem or network access except via tools. Await all required work; unawaited promises are discarded.
Use text(value) for output (objects are JSON), image(item) for an image, content(blocks) for mixed content. exit() ends successfully. store(key,value) and load(key) share serializable values between cells in this session. setTimeout and clearTimeout are available. as_settled(iterableOrMap) and stream_settled(iterableOrMap,callback) give indexed settlements in completion order.
Call await tools.name(args) inside exec. Filter ALL_TOOLS by name or description for full signatures. Example: text((await tools.shell_command({command:"git status -sb"})).output).
Optional first line: // @exec: {"yield_time_ms":10000,"max_output_tokens":10000}. yield_control() yields accumulated output. Collect running cells with wait within 10 minutes. In-flight tool calls settle before yielding. New tool requests after yielding are dispatched at wait; notify(value) is delivered with the next observation.`;
async function render(parts, attachments) {
	const blocks = parts.map((item, index) => {
		if (item.text) {
			const previous = parts[index - 1]?.text?.text;
			return {
				type: "text",
				text: (previous && !previous.endsWith("\n") ? "\n" : "") + item.text.text
			};
		}
		if (item.image) {
			const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\s\S]+)$/.exec(item.image.imageUrl);
			if (match) return {
				type: "image",
				mediaType: match[1],
				data: match[2]
			};
		}
		return {
			type: "text",
			text: "[Unsupported media output]"
		};
	});
	return blocks.some((b) => b.type === "image") ? attachments.admitPromptContent(blocks) : blocks;
}
function instructionFiles(fs) {
	return {
		async resolve(path, options) {
			return {
				path,
				target: await fs.resolve(path, options)
			};
		},
		async stat({ path, target }, signal) {
			const info = await fs.stat(target, signal);
			if (info?.type !== "file" || !/^CLAUDE(?:\.local)?\.md$/.test(basename(path))) return info;
			for (const name of ["AGENTS.md", "AGENTS.local.md"]) try {
				const sibling = await fs.resolve(join(dirname(path), name), { signal });
				if ((await fs.stat(sibling, signal))?.type === "file") return void 0;
			} catch (error) {
				if (error.code !== "FS_NOT_FOUND") throw error;
			}
			return info;
		},
		streamText: ({ target }, signal) => fs.streamText(target, signal)
	};
}
async function apply(ctx) {
	const resolver = createRequire(ctx.profileContext.installAnchor);
	const load = (pkg) => import(pathToFileURL(resolver.resolve("@deepseek-ai/" + pkg)).href);
	const { defineTool } = await load("dsh-tools");
	const { PtcToolRegistry } = await load("dsh-tool-registry-ptc");
	const instructions = ctx.isolate("fs");
	instructions.provide("fs");
	instructions.set("fs", instructionFiles(ctx.fs));
	await instructions.plugin(await load("dsh-agent-instructions"), { maxBytes: 65536 }).await();
	for (const name of ["harness:source", "app:web-surface"]) ctx.systemPrompt.context({
		name,
		order: 0,
		text: "",
		interpolate: false
	});
	const active = new AsyncLocalStorage();
	const hosts = /* @__PURE__ */ new Map();
	function release(agent) {
		const host = hosts.get(agent);
		hosts.delete(agent);
		return host?.close();
	}
	ctx.effect(() => () => Promise.all([...hosts.keys()].map(release)));
	ctx.on("session/event", (session, event) => {
		if (event.type === "sandbox/mode" || event.type === "workspace-root/change" || event.type === "turn/end" && event.data?.reason?.kind === "aborted") {
			for (const agent of hosts.keys()) if (agent.session === session) release(agent);
		}
	}, { global: true });
	const ptc = new PtcToolRegistry(ctx, {
		name: "exec",
		runtime: {
			language: "typescript",
			isolation: "process",
			retainsState: true,
			sandboxMode: "read-only",
			release,
			resolve: (request) => ({
				...request,
				timeoutMs: 12e4
			}),
			async run({ stateOwner, bindings, signal }) {
				const { args, catalog, callId } = active.getStore();
				if (!stateOwner) throw Error("Code Mode requires an agent session");
				let host = hosts.get(stateOwner);
				if (host?.error) {
					const started = Boolean(host.transport);
					await release(stateOwner);
					if (started) throw Error("Code Mode was interrupted. Stored values and cells have reset. Check prior effects before retrying.");
					host = void 0;
				}
				if (!host) {
					if (args.cell_id) throw Error("No active cell in this session");
					host = new CodeMode();
					hosts.set(stateOwner, host);
				}
				const invoke = (key, input) => dispatch(catalog, bindings[0].functions, ctx.attachments, key, input, signal);
				return { output: await render(await host.observe(args, [...catalog.values()].map((t) => t.spec), invoke, signal, callId), ctx.attachments) };
			}
		}
	});
	const transport = ptc.get("exec");
	const definitions = /* @__PURE__ */ new Map();
	function expose(name, description, parameters) {
		definitions.set(name, defineTool({
			name,
			description,
			parameters,
			output: {
				schema: { type: "json" },
				render: transport.output.render
			},
			projectContent: transport.projectContent,
			execute(args, exec) {
				const catalog = buildCatalog(ptc.bindings(exec.agent, exec.toolStep));
				return active.run({
					catalog,
					args,
					callId: exec.callId
				}, () => transport.execute({
					code: args.code ?? "wait",
					description: name
				}, exec));
			}
		}));
	}
	expose("exec", description, { code: {
		type: "string",
		required: true,
		description: "Raw JavaScript source with top-level await. No Markdown fences. Use text() to print."
	} });
	expose("wait", "Use only after exec returns Script running with cell ID. Returns new output since the previous observation. Repeat while running.", {
		cell_id: {
			type: "string",
			required: true
		},
		yield_time_ms: {
			type: "integer",
			description: "Default 10000 ms; maximum 60000."
		},
		max_tokens: {
			type: "integer",
			description: "New output token budget. Default 10000."
		},
		terminate: {
			type: "boolean",
			description: "Stop the cell instead of waiting."
		}
	});
	ctx.tools.setRoot({
		include: (registry) => ptc.include(registry),
		register: (tool) => ptc.register(tool),
		get: (name) => definitions.get(name),
		getAll: () => [...definitions.values()]
	});
	ctx.systemPrompt.section({
		name: "codex-mode:instructions",
		order: 0,
		complete: true,
		interpolate: false,
		text({ toolStep, scope }) {
			const catalog = buildCatalog(ptc.bindings(scope, toolStep));
			const primary = [
				"shell_command",
				"apply_patch",
				"read",
				"grep",
				"glob",
				"view_image",
				"update_plan"
			].flatMap((name) => catalog.has(name) ? [catalog.get(name).spec.signature] : []);
			return `${template.trim()}\n\n# Code Mode\n\nUse exec and wait. All other tools are nested inside exec. Only use available tools, obey current session permissions and approval rules, and use the actual session workspace. Read existing files with tools.read before patching. Check exit_code and collect any job_id via tools.job_output.\n${primary.join("\n")}\nDiscover additional tools through ALL_TOOLS: ${[...catalog.keys()].sort().join(", ")}.`;
		}
	});
}
//#endregion
export { apply, inject, name };
