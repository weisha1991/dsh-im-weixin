import { addAbortListener } from "node:events";
import { isAbsolute } from "node:path";
import { Status } from "@deepseek-ai/cordis-plugin-im-core";
import { ImConnectorError } from "@deepseek-ai/dsh-im-connector";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
//#region lib/types/links.js
/**
* Which platform pages the IM bots page may show and open: the same rule the connector account surfaces apply to
* authorization pages, so a scan page or a fix link never sends the user to a plain-HTTP or non-web address.
*/
const LOOPBACK_HOSTS = new Set([
	"127.0.0.1",
	"localhost",
	"[::1]"
]);
/**
* Whether a page a platform names may reach the browser.
* @param url - the address the platform reported.
* @returns true for an HTTPS address, or an HTTP address on a loopback host such as a local authorization server.
*/
function isOpenablePage(url) {
	if (!URL.canParse(url)) return false;
	const parsed = new URL(url);
	return parsed.protocol === "https:" || parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
}
//#endregion
//#region lib/types/index.js
/**
* `@deepseek-ai/dsh-client-ui-im-connector` Host face: the `imConnector` Remote over `ctx.imConnector`,
* which the IM bots page uses to follow, create, provision, edit, check and remove bots.
*
* Contract:
* - **Following.** `watch` streams the platforms and bots at once and again after each change the connector reports,
*   coalescing changes that arrive before the next read; a page never polls.
* - **Secrets stay on the Host.** No method returns a bot secret; `create` and `setSecret` only accept one.
* - **Failures.** An `ImConnectorError` becomes the Remote failure `imConnector/<code>`; a provisioning run the
*   platform ends without an application becomes `imConnector/provision-failed` with the platform's error code.
* - **Dispatch.** An access update that carries `dispatch` keeps the guidance text, output renderer, delivery mode and
*   tool restrictions of the bot's current dispatcher; one without `dispatch` removes the dispatcher.
* - **Provisioning.** `provision` streams the platform's notices and finally the stored bot. A platform question is
*   refused, and cancelling the stream aborts the run.
* - **Pages.** A page reaches the browser only over HTTPS, or HTTP on a loopback host (`links.ts`): a notice naming
*   another page ends the run with `imConnector/provision-failed` (reason `page`), and a readiness issue keeps its
*   text without the link.
* - **Access.** No method names a resource, so a non-owner Peer reaches them only through a `global` grant.
*/
var __runInitializers = function(thisArg, initializers, value) {
	var useValue = arguments.length > 2;
	for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
	return useValue ? value : void 0;
};
var __esDecorate = function(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
	function accept(f) {
		if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected");
		return f;
	}
	var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
	var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
	var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
	var _, done = false;
	for (var i = decorators.length - 1; i >= 0; i--) {
		var context = {};
		for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
		for (var p in contextIn.access) context.access[p] = contextIn.access[p];
		context.addInitializer = function(f) {
			if (done) throw new TypeError("Cannot add initializers after decoration has completed");
			extraInitializers.push(accept(f || null));
		};
		var result = (0, decorators[i])(kind === "accessor" ? {
			get: descriptor.get,
			set: descriptor.set
		} : descriptor[key], context);
		if (kind === "accessor") {
			if (result === void 0) continue;
			if (result === null || typeof result !== "object") throw new TypeError("Object expected");
			if (_ = accept(result.get)) descriptor.get = _;
			if (_ = accept(result.set)) descriptor.set = _;
			if (_ = accept(result.init)) initializers.unshift(_);
		} else if (_ = accept(result)) if (kind === "field") initializers.unshift(_);
		else descriptor[key] = _;
	}
	if (target) Object.defineProperty(target, contextIn.name, descriptor);
	done = true;
};
var __addDisposableResource = function(env, value, async) {
	if (value !== null && value !== void 0) {
		if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
		var dispose, inner;
		if (async) {
			if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
			dispose = value[Symbol.asyncDispose];
		}
		if (dispose === void 0) {
			if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
			dispose = value[Symbol.dispose];
			if (async) inner = dispose;
		}
		if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
		if (inner) dispose = function() {
			try {
				inner.call(this);
			} catch (e) {
				return Promise.reject(e);
			}
		};
		env.stack.push({
			value,
			dispose,
			async
		});
	} else if (async) env.stack.push({ async: true });
	return value;
};
var __disposeResources = (function(SuppressedError) {
	return function(env) {
		function fail(e) {
			env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
			env.hasError = true;
		}
		var r, s = 0;
		function next() {
			while (r = env.stack.pop()) try {
				if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
				if (r.dispose) {
					var result = r.dispose.call(r.value);
					if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) {
						fail(e);
						return next();
					});
				} else s |= 1;
			} catch (e) {
				fail(e);
			}
			if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
			if (env.hasError) throw env.error;
		}
		return next();
	};
})(typeof SuppressedError === "function" ? SuppressedError : function(error, suppressed, message) {
	var e = new Error(message);
	return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
const STATUS_NAMES = {
	[Status.OFFLINE]: "offline",
	[Status.ONLINE]: "online",
	[Status.CONNECT]: "connect",
	[Status.DISCONNECT]: "disconnect",
	[Status.RECONNECT]: "reconnect"
};
let ImConnectorController = (() => {
	let _classSuper = TypertRemoteService;
	let _instanceExtraInitializers = [];
	let _watch_decorators;
	let _create_decorators;
	let _update_decorators;
	let _setSecret_decorators;
	let _removeBot_decorators;
	let _check_decorators;
	let _provision_decorators;
	return class ImConnectorController extends _classSuper {
		static {
			const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
			_watch_decorators = [Remote({ mode: "stream" })];
			_create_decorators = [Remote];
			_update_decorators = [Remote];
			_setSecret_decorators = [Remote];
			_removeBot_decorators = [Remote];
			_check_decorators = [Remote];
			_provision_decorators = [Remote({ mode: "stream" })];
			__esDecorate(this, null, _watch_decorators, {
				kind: "method",
				name: "watch",
				static: false,
				private: false,
				access: {
					has: (obj) => "watch" in obj,
					get: (obj) => obj.watch
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _create_decorators, {
				kind: "method",
				name: "create",
				static: false,
				private: false,
				access: {
					has: (obj) => "create" in obj,
					get: (obj) => obj.create
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _update_decorators, {
				kind: "method",
				name: "update",
				static: false,
				private: false,
				access: {
					has: (obj) => "update" in obj,
					get: (obj) => obj.update
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _setSecret_decorators, {
				kind: "method",
				name: "setSecret",
				static: false,
				private: false,
				access: {
					has: (obj) => "setSecret" in obj,
					get: (obj) => obj.setSecret
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _removeBot_decorators, {
				kind: "method",
				name: "removeBot",
				static: false,
				private: false,
				access: {
					has: (obj) => "removeBot" in obj,
					get: (obj) => obj.removeBot
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _check_decorators, {
				kind: "method",
				name: "check",
				static: false,
				private: false,
				access: {
					has: (obj) => "check" in obj,
					get: (obj) => obj.check
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _provision_decorators, {
				kind: "method",
				name: "provision",
				static: false,
				private: false,
				access: {
					has: (obj) => "provision" in obj,
					get: (obj) => obj.provision
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			if (_metadata) Object.defineProperty(this, Symbol.metadata, {
				enumerable: true,
				configurable: true,
				writable: true,
				value: _metadata
			});
		}
		static inject = ["imConnector"];
		/** Ends every open `watch` stream when the Remote is withdrawn. */
		lifetime = (__runInitializers(this, _instanceExtraInitializers), new AbortController());
		constructor(ctx) {
			super(ctx, "imConnectorController", { namespace: "imConnector" });
			ctx.effect(() => () => {
				this.lifetime.abort(/* @__PURE__ */ new Error("imConnector: Remote withdrawn"));
			}, "imConnector: watch streams");
		}
		/**
		* Follow the registered platforms and every stored bot with its run state.
		* @param signal - the page's observation lifetime; withdrawing the Remote also ends the stream.
		* @returns the current snapshot, then a new one after each change, coalescing changes that arrive before the next read.
		*/
		async *watch(signal) {
			const env_1 = {
				stack: [],
				error: void 0,
				hasError: false
			};
			try {
				const combined = AbortSignal.any([signal, this.lifetime.signal]);
				let wake = Promise.withResolvers();
				let changed = true;
				const notify = () => {
					changed = true;
					wake.resolve();
				};
				const stop = this.ctx.imConnector.observe(notify);
				__addDisposableResource(env_1, addAbortListener(combined, notify), false);
				try {
					for (;;) {
						if (!changed) await wake.promise;
						if (combined.aborted) return;
						wake = Promise.withResolvers();
						changed = false;
						yield this.snapshot();
					}
				} finally {
					stop();
				}
			} catch (e_1) {
				env_1.error = e_1;
				env_1.hasError = true;
			} finally {
				__disposeResources(env_1);
			}
		}
		/**
		* Store a bot from credentials the user already has, and start it when it is enabled.
		* @param request - the bot's fields and secret.
		* @param signal - request cancellation before the bot is stored.
		* @returns the stored bot.
		* @throws `imConnector/configuration` for an empty field, a relative dispatcher directory or refused options,
		*   `imConnector/conflict` for a second bot of the same application, `imConnector/unavailable` for an unregistered
		*   platform.
		*/
		async create(request, signal) {
			signal.throwIfAborted();
			const bot = await connectorCall(this.ctx.imConnector.create({
				platform: request.platform,
				label: request.label,
				appId: request.appId,
				secret: request.secret,
				...request.options === void 0 ? {} : { options: request.options },
				...request.enabled === void 0 ? {} : { enabled: request.enabled },
				access: accessOf(request.access, void 0)
			}));
			return this.view(bot);
		}
		/**
		* Replace fields of one bot. New options restart its adapter; a new label, `enabled` or access does not restart it.
		* @param id - the bot id.
		* @param patch - the fields to replace.
		* @param signal - request cancellation before the update starts.
		* @returns the stored bot.
		* @throws `imConnector/not-found` for an unknown bot, `imConnector/configuration` for an empty label, a relative
		*   dispatcher directory or refused options.
		*/
		async update(id, patch, signal) {
			signal.throwIfAborted();
			const current = this.ctx.imConnector.get(id);
			if (current === void 0) throw new RemoteError("imConnector/not-found", `No IM connector bot ${id} exists.`, {});
			const next = {
				...patch.label === void 0 ? {} : { label: patch.label },
				...patch.options === void 0 ? {} : { options: patch.options },
				...patch.enabled === void 0 ? {} : { enabled: patch.enabled },
				...patch.access === void 0 ? {} : { access: accessOf(patch.access, current.access.dispatch) }
			};
			return this.view(await connectorCall(this.ctx.imConnector.update(id, next)));
		}
		/**
		* Replace the secret of one bot and restart its adapter.
		* @param id - the bot id.
		* @param secret - the new application secret.
		* @param signal - request cancellation before the secret is written.
		* @throws `imConnector/not-found` for an unknown bot, `imConnector/configuration` for an empty secret.
		*/
		async setSecret(id, secret, signal) {
			signal.throwIfAborted();
			await connectorCall(this.ctx.imConnector.setSecret(id, secret));
		}
		/**
		* Stop and delete one bot with its admission rule and secret; the platform application is left as it is.
		* @param id - the bot id.
		* @param signal - request cancellation before the removal starts.
		* @throws `imConnector/not-found` for an unknown bot.
		*/
		async removeBot(id, signal) {
			signal.throwIfAborted();
			await connectorCall(this.ctx.imConnector.remove(id));
		}
		/**
		* Ask the platform whether one bot's application is set up to run it.
		* @param id - the bot id.
		* @param signal - aborts the inspection.
		* @returns `ready`, `incomplete` with the platform's issues, or `unknown` with the reason.
		* @throws `imConnector/not-found` for an unknown bot, `imConnector/unavailable` for an unregistered platform,
		*   `imConnector/configuration` for refused options or a missing secret.
		*/
		async check(id, signal) {
			signal.throwIfAborted();
			const readiness = await connectorCall(this.ctx.imConnector.check(id, signal));
			if (readiness.kind !== "incomplete") return readiness;
			return {
				kind: "incomplete",
				issues: readiness.issues.map(({ url, ...issue }) => url === void 0 || !isOpenablePage(url) ? issue : {
					...issue,
					url
				})
			};
		}
		/**
		* Create a platform application through the platform's QR code or link, then store and start a bot for it.
		* Yields each notice the platform sends, where a later notice replaces an earlier one, then the stored bot.
		* A question the platform asks is refused, which ends the run with `imConnector/provision-failed` (reason `prompt`).
		* @param request - the bot's fields and whether the scanning user is admitted.
		* @param signal - ends the run; cancelling or leaving the stream aborts it before the bot is stored.
		* @returns notices, then one `created` frame.
		* @throws `imConnector/unavailable` for an unregistered platform or one that cannot create applications,
		*   `imConnector/configuration` for an empty label, a relative dispatcher directory or refused options,
		*   `imConnector/conflict` for an application that already has a bot, `imConnector/provision-failed` when the
		*   platform ends the run without an application.
		*/
		async *provision(request, signal) {
			const env_2 = {
				stack: [],
				error: void 0,
				hasError: false
			};
			try {
				signal.throwIfAborted();
				const access = accessOf(request.access, void 0);
				const run = new AbortController();
				__addDisposableResource(env_2, addAbortListener(signal, () => {
					run.abort(signal.reason);
				}), false);
				const frames = [];
				const pending = {};
				const settle = (outcome) => {
					pending.outcome = outcome;
					pending.wake?.();
				};
				const done = this.ctx.imConnector.provision({
					platform: request.platform,
					label: request.label,
					...request.options === void 0 ? {} : { options: request.options },
					...request.enabled === void 0 ? {} : { enabled: request.enabled },
					access,
					admitOwner: request.admitOwner,
					signal: run.signal,
					interaction: {
						notify: (notice) => {
							if (notice.url !== void 0 && !isOpenablePage(notice.url)) {
								run.abort(new UnsafePage(notice.url));
								return;
							}
							frames.push({
								kind: "notice",
								message: notice.message,
								...notice.url === void 0 ? {} : { url: notice.url },
								...notice.code === void 0 ? {} : { code: notice.code }
							});
							pending.wake?.();
						},
						prompt: () => Promise.reject(new PromptRefused())
					}
				}).then((bot) => {
					settle({
						ok: true,
						bot
					});
				}, (error) => {
					const reason = run.signal.reason;
					settle({
						ok: false,
						error: reason instanceof UnsafePage ? reason : error
					});
				});
				try {
					while (true) {
						for (let frame = frames.shift(); frame !== void 0; frame = frames.shift()) yield frame;
						const { outcome } = pending;
						if (outcome !== void 0) {
							if (!outcome.ok) throw provisionFailure(outcome.error, signal);
							yield {
								kind: "created",
								bot: this.view(outcome.bot)
							};
							return;
						}
						await new Promise((resolve) => {
							pending.wake = resolve;
						});
						pending.wake = void 0;
					}
				} finally {
					run.abort(/* @__PURE__ */ new Error("The provisioning stream ended."));
					await done;
				}
			} catch (e_2) {
				env_2.error = e_2;
				env_2.hasError = true;
			} finally {
				__disposeResources(env_2);
			}
		}
		snapshot() {
			const connector = this.ctx.imConnector;
			return {
				platforms: connector.platforms(),
				bots: connector.list().map((bot) => this.view(bot))
			};
		}
		view(bot) {
			const ownerAvatar = bot.owner === void 0 ? void 0 : this.ctx.imConnector.userAvatar(bot.id, bot.owner);
			return {
				id: bot.id,
				platform: bot.platform,
				label: bot.label,
				appId: bot.appId,
				...bot.owner === void 0 ? {} : { owner: bot.owner },
				...ownerAvatar === void 0 ? {} : { ownerAvatar },
				enabled: bot.enabled,
				options: optionsView(bot.options),
				access: accessView(bot.access),
				state: this.stateOf(bot.id),
				createdAt: bot.createdAt,
				updatedAt: bot.updatedAt
			};
		}
		stateOf(id) {
			const state = this.ctx.imConnector.state(id);
			if (state.kind !== "running") return state;
			return {
				kind: "running",
				status: state.status === void 0 ? "unknown" : STATUS_NAMES[state.status],
				...state.avatar === void 0 ? {} : { avatar: state.avatar }
			};
		}
	};
})();
/** The end of a run whose platform named a page the browser must not open. */
var UnsafePage = class extends Error {
	code = "page";
	constructor(url) {
		super(`The platform named a page that is not served over HTTPS: ${url}`);
		this.name = "UnsafePage";
	}
};
/** The rejection of a platform question, which the page cannot answer. */
var PromptRefused = class extends Error {
	code = "prompt";
	constructor() {
		super("The bot page cannot answer questions during provisioning.");
		this.name = "PromptRefused";
	}
};
/**
* Await one connector operation, turning its typed failure into the matching Remote failure.
* @param operation - the pending connector call.
* @returns its value.
*/
async function connectorCall(operation) {
	try {
		return await operation;
	} catch (error) {
		throw remoteFailure(error);
	}
}
function remoteFailure(error) {
	if (!(error instanceof ImConnectorError)) return error;
	return new RemoteError(`imConnector/${error.code}`, error.message, {}, { cause: error });
}
function provisionFailure(error, signal) {
	if (signal.aborted) return signal.reason;
	if (error instanceof ImConnectorError) return remoteFailure(error);
	const message = error instanceof Error ? error.message : String(error);
	const reason = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : void 0;
	return new RemoteError("imConnector/provision-failed", message, reason === void 0 ? {} : { reason }, { cause: error });
}
/**
* Validate the access a page sent and merge its dispatcher over the bot's current one.
* @throws `imConnector/configuration` for an empty id or dispatcher field, or a relative directory.
*/
function accessOf(view, current) {
	if ([...view.chats, ...view.users].some((id) => id.trim() === "")) throw new RemoteError("imConnector/configuration", "Admitted chat and user ids must not be empty.", {});
	const { dispatch } = view;
	if (dispatch === void 0) return {
		chats: view.chats,
		users: view.users,
		writable: view.writable
	};
	if ([
		dispatch.agentPreset,
		dispatch.provider,
		dispatch.model
	].some((value) => value.trim() === "") || !isAbsolute(dispatch.cwd)) throw new RemoteError("imConnector/configuration", "A dispatcher requires an agent preset, a provider, a model and an absolute working directory.", {});
	return {
		chats: view.chats,
		users: view.users,
		writable: view.writable,
		dispatch: {
			...current,
			...dispatch
		}
	};
}
function accessView(access) {
	const { dispatch } = access;
	return {
		chats: access.chats,
		users: access.users,
		writable: access.writable,
		...dispatch === void 0 ? {} : { dispatch: {
			agentPreset: dispatch.agentPreset,
			provider: dispatch.provider,
			model: dispatch.model,
			cwd: dispatch.cwd
		} }
	};
}
function optionsView(options) {
	const view = {};
	for (const [key, value] of Object.entries(options)) if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") view[key] = value;
	return view;
}
//#endregion
export { ImConnectorController as default };
