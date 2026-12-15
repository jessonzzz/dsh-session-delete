/**
 * Client half of `dsh-session-delete`.
 *
 * Contributes:
 *   - a danger "Delete session…" action (order 500) to the Session context
 *     menu through the host's `contextMenus` service, so it renders as a
 *     native menu row in both the row "..." button and the right-click menu;
 *     its glyph is registered into the keyed `contextMenu.icon` slot;
 *   - the confirmation dialog behind it in `shell.overlay`, following the
 *     host's archive-confirmation pattern (Modal focus/Escape behavior, danger
 *     confirm action);
 *   - the `sessionDelete/delete` Remote (mounted through `ctx.remote.$mount`)
 *     whose Host service stops running work, removes the stored session data,
 *     and drops its registry rows.
 *
 * Menu actions are plain data resolved by the host's context-menu overlay; the
 * dialog markup and CSS are copied from the host UI primitives (`Modal`,
 * `Button`) under the plugin's own `sd_` class prefix, using only
 * `--dsw-alias-*` theme tokens.
 */
window.__ModuleLoader__.load({
	id: "dsh-session-delete",
	factory(require) {
		const React = require("react");
		const zod = require("zod");
		const h = React.createElement;

		//#region remote-info (TypertRemoteInfo contract shape from @deepseek-ai/dsh-typert-protocol)
		/** Lazy assembly of generated Remote definitions using caller-supplied Zod; no runtime imports. */
		function createTypertRemoteInfo(spec, zodRuntime) {
			return new RemoteInfo(spec, zodRuntime);
		}
		class RemoteInfo {
			constructor(spec, zodRuntime) {
				this.spec = spec;
				this.zod = zodRuntime;
				this.index = undefined;
			}
			get package() {
				return this.spec.package;
			}
			get descriptors() {
				return this.resolve().descriptors;
			}
			get methods() {
				return this.resolve().methods;
			}
			resolve() {
				if (this.index !== undefined) return this.index;
				const zodRuntime = this.zod;
				const descriptors = [];
				const methods = Object.create(null);
				for (const [endpoint, definition] of Object.entries(this.spec.methods)) {
					const separator = endpoint.indexOf("/");
					const namespace = endpoint.slice(0, separator);
					const method = endpoint.slice(separator + 1);
					const parameters = definition.parameters.map((parameter) => ({
						...parameter,
						wire: parameter.wire ?? parameter.name
					}));
					const descriptor = {
						...definition,
						id: `${this.spec.package}#${endpoint}`,
						namespace,
						method,
						parameters,
						result:
							definition.result.description === undefined
								? definition.result
								: new ResultValue(definition.result)
					};
					if (definition.invocation.kind === "direct") {
						const inputs = [];
						methods[endpoint] = Object.assign(descriptor, {
							input(options) {
								const strict = options?.strict === true;
								return (inputs[strict ? 1 : 0] ??= new NamedInput(parameters, strict, zodRuntime));
							},
							invoke(remote, input, signal) {
								const named = input;
								const values = parameters.map((parameter) => named[parameter.wire]);
								if (definition.cancellation !== undefined) values.push(signal);
								const receiver = Reflect.get(remote, namespace);
								return Reflect.get(receiver, method).apply(receiver, values);
							}
						});
					}
					descriptors.push(descriptor);
				}
				return (this.index = { descriptors, methods });
			}
		}
		function optional(parameter) {
			return parameter.source === "json" && parameter.acceptsUndefined === true;
		}
		class NamedInput {
			constructor(parameters, strict, zodRuntime) {
				this.parameters = parameters;
				this.strict = strict;
				this.zod = zodRuntime;
				this.schema = undefined;
				this.projection = undefined;
			}
			codec(parameter) {
				return this.strict ? parameter.strictCodec : parameter.codec;
			}
			create = () =>
				(this.schema ??= this.zod.strictObject(
					Object.fromEntries(
						this.parameters.map((parameter) => {
							const value = this.codec(parameter).create();
							return [parameter.wire, optional(parameter) ? value.optional() : value.nonoptional()];
						})
					)
				));
			get jsonSchema() {
				return this.project().jsonSchema;
			}
			get jsonSchemaError() {
				return this.project().jsonSchemaError;
			}
			project() {
				if (this.projection !== undefined) return this.projection;
				const unavailable = this.parameters.find((parameter) => this.codec(parameter).jsonSchema === undefined);
				if (unavailable !== undefined)
					return (this.projection = {
						jsonSchemaError:
							this.codec(unavailable).jsonSchemaError ?? `No JSON Schema for parameter ${unavailable.wire}`
					});
				return (this.projection = {
					jsonSchema: {
						type: "object",
						properties: Object.fromEntries(
							this.parameters.map((parameter) => [
								parameter.wire,
								{
									...this.codec(parameter).jsonSchema,
									...(parameter.description === undefined ? {} : { description: parameter.description })
								}
							])
						),
						required: this.parameters
							.filter((parameter) => !optional(parameter))
							.map((parameter) => parameter.wire),
						additionalProperties: false
					}
				});
			}
		}
		class ResultValue {
			constructor(spec) {
				this.spec = spec;
				this.projection = undefined;
			}
			get mode() {
				return this.spec.mode;
			}
			get typeSymbol() {
				return this.spec.typeSymbol;
			}
			get create() {
				return this.spec.create;
			}
			get decode() {
				return this.spec.decode;
			}
			get encode() {
				return this.spec.encode;
			}
			get description() {
				return this.spec.description;
			}
			get jsonSchemaError() {
				return this.spec.jsonSchemaError;
			}
			get jsonSchema() {
				if (this.projection === undefined) {
					const schema = this.spec.jsonSchema;
					this.projection = {
						value:
							schema === undefined
								? undefined
								: { ...schema, description: this.spec.description }
					};
				}
				return this.projection.value;
			}
		}
		//#endregion

		//#region wire codecs (mirroring the Host half)
		const PACKAGE_NAME = "dsh-session-delete";
		const MAX_SESSION_ID = 256;
		const MAX_BATCH_ID = 80;
		const BATCH_ID_PATTERN = /^b_\d{8}-\d{6}_[0-9a-f]{6}$/;
		function requestSchema() {
			return zod.z.strictObject({
				sessionId: zod.z
					.string()
					.min(1)
					.max(MAX_SESSION_ID)
					.describe("Exact Session id, as listed in the sidebar."),
				stopActivity: zod.z
					.boolean()
					.optional()
					.describe("Stop running work instead of refusing; omission defaults to true."),
				displayTitle: zod.z
					.string()
					.max(300)
					.optional()
					.describe("Display title snapshot fallback used when the projection cache has no title.")
			});
		}
		function resultSchema() {
			return zod.z.strictObject({
				ok: zod.z.boolean(),
				sessionId: zod.z.string(),
				stopped: zod.z.boolean(),
				filesRemoved: zod.z.boolean(),
				filesRemaining: zod.z.array(zod.z.string()),
				memoryResident: zod.z.boolean(),
				subagentsRemoved: zod.z.number(),
				trashed: zod.z.boolean(),
				batchId: zod.z.string().optional(),
				expiresAt: zod.z.number().optional(),
				message: zod.z.string().optional()
			});
		}
		function requestCodec() {
			return {
				mode: "strict",
				typeSymbol: `${PACKAGE_NAME}/types#SessionDeleteRequest`,
				create: requestSchema,
				description: "which Session to delete and whether to stop its running work.",
				jsonSchema: {
					type: "object",
					properties: {
						sessionId: {
							type: "string",
							maxLength: MAX_SESSION_ID,
							description: "Exact Session id, as listed in the sidebar."
						},
						stopActivity: {
							type: "boolean",
							description: "Stop running work instead of refusing; omission defaults to true."
						},
						displayTitle: {
							type: "string",
							maxLength: 300,
							description: "Display title snapshot fallback used when the projection cache has no title."
						}
					},
					required: ["sessionId"],
					additionalProperties: false
				}
			};
		}
		function resultCodec() {
			return {
				mode: "strict",
				typeSymbol: `${PACKAGE_NAME}/types#SessionDeleteResult`,
				create: resultSchema,
				description: "deletion outcome: registry removal, stop status, and any files that could not be removed.",
				jsonSchema: {
					type: "object",
					properties: {
						ok: { type: "boolean" },
						sessionId: { type: "string" },
						stopped: { type: "boolean" },
						filesRemoved: { type: "boolean" },
						filesRemaining: { type: "array", items: { type: "string" } },
						memoryResident: { type: "boolean" },
						subagentsRemoved: { type: "integer" },
						trashed: { type: "boolean" },
						batchId: { type: "string" },
						expiresAt: { type: "number" },
						message: { type: "string" }
					},
					required: [
						"ok",
						"sessionId",
						"stopped",
						"filesRemoved",
						"filesRemaining",
						"memoryResident",
						"subagentsRemoved",
						"trashed"
					],
					additionalProperties: false
				}
			};
		}
		const batchViewSchema = () =>
			zod.z.strictObject({
				batchId: zod.z.string(),
				title: zod.z.string(),
				workspaceTitle: zod.z.string().optional(),
				deletedAt: zod.z.number(),
				expiresAt: zod.z.number(),
				sessionCount: zod.z.number(),
				subagentCount: zod.z.number(),
				bytes: zod.z.number()
			});
		const listRequestSchema = () => zod.z.strictObject({});
		const listResultSchema = () => zod.z.strictObject({ batches: zod.z.array(batchViewSchema()) });
		const batchRequestSchema = () =>
			zod.z.strictObject({ batchId: zod.z.string().min(1).max(MAX_BATCH_ID).regex(BATCH_ID_PATTERN) });
		const restoreResultSchema = () =>
			zod.z.strictObject({
				ok: zod.z.boolean(),
				restored: zod.z.number().optional(),
				sessionId: zod.z.string().optional(),
				message: zod.z.string().optional()
			});
		const purgeResultSchema = () =>
			zod.z.strictObject({ ok: zod.z.boolean(), purged: zod.z.boolean().optional(), message: zod.z.string().optional() });
		const clearResultSchema = () =>
			zod.z.strictObject({ ok: zod.z.boolean(), purged: zod.z.number().optional(), message: zod.z.string().optional() });
		const EMPTY_REQUEST_JSON_SCHEMA = { type: "object", properties: {}, required: [], additionalProperties: false };
		const codec = (typeName, create, description, jsonSchema) => ({
			mode: "strict",
			typeSymbol: `${PACKAGE_NAME}/types#${typeName}`,
			create,
			description,
			jsonSchema
		});
		const listRequestCodec = () =>
			codec("TrashListRequest", listRequestSchema, "list the recycle bin", EMPTY_REQUEST_JSON_SCHEMA);
		const listResultCodec = () =>
			codec("TrashListResult", listResultSchema, "recycle-bin batches", {
				type: "object",
				properties: {
					batches: {
						type: "array",
						items: {
							type: "object",
							properties: {
								batchId: { type: "string" },
								title: { type: "string" },
								workspaceTitle: { type: "string" },
								deletedAt: { type: "number" },
								expiresAt: { type: "number" },
								sessionCount: { type: "integer" },
								subagentCount: { type: "integer" },
								bytes: { type: "integer" }
							},
							required: ["batchId", "title", "deletedAt", "expiresAt", "sessionCount", "subagentCount", "bytes"],
							additionalProperties: false
						}
					}
				},
				required: ["batches"],
				additionalProperties: false
			});
		const batchRequestCodec = () =>
			codec("TrashBatchRequest", batchRequestSchema, "which recycle-bin batch to act on", {
				type: "object",
				properties: {
					batchId: { type: "string", maxLength: MAX_BATCH_ID, pattern: "^b_[0-9]{8}-[0-9]{6}_[0-9a-f]{6}$" }
				},
				required: ["batchId"],
				additionalProperties: false
			});
		const restoreResultCodec = () =>
			codec("TrashRestoreResult", restoreResultSchema, "restore outcome", {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					restored: { type: "integer" },
					sessionId: { type: "string" },
					message: { type: "string" }
				},
				required: ["ok"],
				additionalProperties: false
			});
		const purgeResultCodec = () =>
			codec("TrashPurgeResult", purgeResultSchema, "purge outcome", {
				type: "object",
				properties: { ok: { type: "boolean" }, purged: { type: "boolean" }, message: { type: "string" } },
				required: ["ok"],
				additionalProperties: false
			});
		const clearResultCodec = () =>
			codec("TrashClearResult", clearResultSchema, "clear outcome", {
				type: "object",
				properties: { ok: { type: "boolean" }, purged: { type: "integer" }, message: { type: "string" } },
				required: ["ok"],
				additionalProperties: false
			});
		const trashMethod = (description, requestCodec, resultCodec) => ({
			service: "sessionDelete",
			description,
			invocation: { kind: "direct" },
			parameters: [
				{
					name: "request",
					description,
					source: "json",
					codec: requestCodec(),
					strictCodec: requestCodec()
				}
			],
			cancellation: { parameter: "signal" },
			result: resultCodec()
		});
		const TYPERT_REMOTE = createTypertRemoteInfo(
			{
				package: PACKAGE_NAME,
				methods: {
					"sessionDelete/delete": {
						service: "sessionDelete",
						description:
							"Move one Session and its subagents into the recycle bin: stop running work, move the stored data, and drop its registry rows.",
						invocation: { kind: "direct" },
						parameters: [
							{
								name: "request",
								description: "which Session to delete and whether to stop its running work.",
								source: "json",
								codec: requestCodec(),
								strictCodec: requestCodec()
							}
						],
						cancellation: { parameter: "signal" },
						result: resultCodec()
					},
					"sessionDelete/list": trashMethod(
						"List the recycle-bin batches with their title, workspace, deletion time, expiry and size.",
						listRequestCodec,
						listResultCodec
					),
					"sessionDelete/restore": trashMethod(
						"Restore one recycle-bin batch: move the stored Session logs back and re-attach them to their original workspace.",
						batchRequestCodec,
						restoreResultCodec
					),
					"sessionDelete/purge": trashMethod(
						"Permanently erase one recycle-bin batch right now.",
						batchRequestCodec,
						purgeResultCodec
					),
					"sessionDelete/clear": trashMethod(
						"Permanently erase every batch in the recycle bin right now.",
						listRequestCodec,
						clearResultCodec
					)
				}
			},
			zod.z
		);
		//#endregion

		//#region styles (copied from the host primitives under the sd_ prefix)
		const CSS = `
.sd_btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;border:none;border-radius:var(--dsw-radius-md);cursor:pointer;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:transparent;padding:0 14px}
.sd_btn:disabled{cursor:not-allowed;opacity:.4}
.sd_btnMd{height:36px}
.sd_btnGhost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.sd_btnOutline{border:.5px solid var(--dsw-alias-border-l3);background:transparent}
.sd_btnOutline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.sd_dangerAction:not(:disabled){color:var(--dsw-alias-state-error-primary)}
.sd_modalRoot{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}
.sd_modalMask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;backdrop-filter:var(--dsw-mask-blur)}
.sd_modalMask:after{content:"";position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1);animation:sd_modalEnter var(--ds-transition-duration) var(--ds-ease-in-out)}
.sd_modalDialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(440px,100%);max-height:100%;padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent);animation:sd_modalEnter var(--ds-transition-duration) var(--ds-ease-in-out)}
@keyframes sd_modalEnter{0%{opacity:0}to{opacity:1}}
.sd_modalDialog:focus{outline:none}
.sd_modalContent{display:flex;flex-direction:column;width:100%;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.sd_modalHeader{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 14px 12px 24px}
.sd_modalTitle{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}
.sd_modalClose{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary)}
.sd_modalClose:hover{background:var(--dsw-alias-interactive-bg-hover)}
.sd_modalDescription{margin:0;padding:0 24px;font-size:14px;line-height:22px;font-weight:400;color:var(--dsw-alias-label-primary)}
.sd_modalBody{display:flex;flex-direction:column;min-width:0;margin-top:20px;padding:0 24px}
.sd_modalFooter{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 24px}
.sd_warning{display:flex;align-items:flex-start;gap:10px;color:var(--dsw-alias-label-secondary);font-size:14px;line-height:22px}
.sd_warning p{margin:0}
.sd_warningIcon{flex:none;margin-top:2px;color:var(--dsw-alias-state-error-primary)}
.sd_status{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.sd_error{color:var(--dsw-alias-state-error-primary);margin-top:8px;font-size:12px;line-height:18px}
.sd_btnSm{height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:7px}
.sd_trashPage{display:flex;flex-direction:column;gap:14px;padding:2px 0 28px;max-width:860px}
.sd_trashHead{display:flex;align-items:center;gap:10px}
.sd_trashHeadIcon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:9px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.sd_trashTitle{margin:0;font-size:20px;line-height:28px;font-weight:600;color:var(--dsw-alias-label-primary)}
.sd_trashCount{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover);border-radius:999px;padding:2px 9px;white-space:nowrap}
.sd_trashActions{margin-left:auto;display:flex;gap:8px}
.sd_trashDesc{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.sd_trashList{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l3);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-2)}
.sd_trashRow{display:flex;align-items:center;gap:12px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-l3)}
.sd_trashRow:last-child{border-bottom:none}
.sd_trashMain{flex:1;min-width:0}
.sd_trashName{font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sd_trashMeta{font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary);margin-top:2px}
.sd_trashRemain{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap;min-width:88px;text-align:right}
.sd_trashRemainSoon{color:var(--dsw-alias-state-error-primary)}
.sd_trashWhen{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:none}
.sd_trashRowActions{display:flex;gap:6px;flex:none}
.sd_trashEmpty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:44px 16px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;border:1px dashed var(--dsw-alias-border-l3);border-radius:12px}
.sd_trashErr{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.sd_trashFoot{font-size:12px;line-height:19px;color:var(--dsw-alias-label-secondary)}
.sd_trashFoot code{font-family:Consolas,"Cascadia Mono",monospace;font-size:11.5px}
`;
		function insertStyles(css) {
			if (typeof document === "undefined") return () => {};
			const tag = document.createElement("style");
			tag.dataset.plugin = PACKAGE_NAME;
			tag.textContent = css;
			document.head.appendChild(tag);
			return () => {
				tag.remove();
			};
		}
		//#endregion

		//#region icons (trash and warning follow the host icon set; close is drawn locally)
		function TrashIcon(props) {
			const size = props?.size ?? 14;
			return h(
				"svg",
				{
					width: size,
					height: size,
					viewBox: "0 0 16 16",
					fill: "none",
					xmlns: "http://www.w3.org/2000/svg",
					"aria-hidden": true,
					strokeWidth: 1
				},
				h("path", { d: "M1.28149 3.88831H14.7187", stroke: "currentColor" }),
				h("path", {
					d: "M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833",
					stroke: "currentColor"
				}),
				h("path", {
					d: "M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831",
					stroke: "currentColor"
				}),
				h("path", { d: "M6.44946 6.98926V11.1238", stroke: "currentColor" }),
				h("path", { d: "M9.55054 6.98926V11.1238", stroke: "currentColor" })
			);
		}
		function WarningIcon(props) {
			const size = props?.size ?? 16;
			return h(
				"svg",
				{
					width: size,
					height: size,
					viewBox: "0 0 16 16",
					fill: "none",
					xmlns: "http://www.w3.org/2000/svg",
					"aria-hidden": true,
					strokeWidth: 1
				},
				h("path", {
					d: "M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z",
					stroke: "currentColor"
				}),
				h("path", { d: "M8 4.29199V9.79199", stroke: "currentColor" }),
				h("path", { d: "M8 10.708V11.708", stroke: "currentColor" })
			);
		}
		function CloseIcon(props) {
			const size = props?.size ?? 14;
			return h(
				"svg",
				{
					width: size,
					height: size,
					viewBox: "0 0 16 16",
					fill: "none",
					xmlns: "http://www.w3.org/2000/svg",
					"aria-hidden": true,
					strokeWidth: 1.2
				},
				h("path", { d: "M3.7 3.7L12.3 12.3", stroke: "currentColor", strokeLinecap: "round" }),
				h("path", { d: "M12.3 3.7L3.7 12.3", stroke: "currentColor", strokeLinecap: "round" })
			);
		}
		//#endregion

		//#region copied primitives (Button / Modal behavior)
		function Button({ variant = "ghost", size = "md", className, children, ...rest }) {
			return h(
				"button",
				{
					type: "button",
					className: ["sd_btn", `sd_btn_${variant}`, `sd_btn_${size}`, className].filter(Boolean).join(" "),
					...rest
				},
				children
			);
		}
		/** Modal focus/Escape behavior copied from the host Modal primitive. */
		function useModalBehavior(ref, open, onClose) {
			const onCloseRef = React.useRef(onClose);
			onCloseRef.current = onClose;
			React.useLayoutEffect(() => {
				const node = ref.current;
				if (!open || node === null) return;
				const doc = node.ownerDocument;
				const previous = doc.activeElement;
				const focusables =
					'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]';
				const target = node.querySelector("[data-modal-autofocus]") ?? node.querySelector(focusables) ?? node;
				if (!node.contains(doc.activeElement)) target.focus?.();
				const onKeyDown = (event) => {
					if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
					if (event.key === "Escape" && !event.shiftKey) {
						event.preventDefault();
						if (!event.repeat) onCloseRef.current();
						return;
					}
					if (event.key !== "Tab") return;
					const items = [...node.querySelectorAll(focusables)].filter(
						(el) => el.closest("[inert], [hidden]") === null
					);
					const first = items[0] ?? node;
					const last = items[items.length - 1] ?? node;
					const active = doc.activeElement;
					const wrap = event.shiftKey ? active === first : active === last;
					if (active === node || !node.contains(active) || wrap) {
						event.preventDefault();
						(event.shiftKey ? last : first).focus();
					}
				};
				doc.addEventListener("keydown", onKeyDown);
				return () => {
					doc.removeEventListener("keydown", onKeyDown);
					const restore = previous instanceof HTMLElement && previous.isConnected ? previous : null;
					restore?.focus?.();
				};
			}, [ref, open]);
		}
		function Modal({ open, onClose, title, closeLabel, description, children, footer, className }) {
			const ref = React.useRef(null);
			useModalBehavior(ref, open, onClose);
			if (!open) return null;
			return h(
				"div",
				{ className: "sd_modalRoot", role: "presentation" },
				h("div", {
					className: "sd_modalMask",
					"aria-hidden": "true",
					onClick: onClose
				}),
				h(
					"div",
					{
						ref,
						tabIndex: -1,
						className: className ? `sd_modalDialog ${className}` : "sd_modalDialog",
						role: "dialog",
						"aria-modal": "true",
						"aria-label": title
					},
					h(
						"div",
						{ className: "sd_modalContent" },
						h(
							"div",
							{ className: "sd_modalHeader" },
							h("h2", { className: "sd_modalTitle" }, title),
							h(
								"button",
								{
									type: "button",
									className: "sd_modalClose",
									"aria-label": closeLabel,
									onClick: onClose
								},
								h(CloseIcon, { size: 14 })
							)
						),
						description !== undefined && description !== ""
							? h("p", { className: "sd_modalDescription" }, description)
							: null,
						h("div", { className: "sd_modalBody" }, children)
					),
					footer !== undefined ? h("div", { className: "sd_modalFooter" }, footer) : null
				)
			);
		}
		//#endregion

		//#region locale
		const NS = "sessionDelete";
		const en = {
			"menu.deleteSession": "Move to recycle bin\u2026",
			"confirm.title": "Move this session to the recycle bin?",
			"confirm.desc": "\u201c{title}\u201d and its stored conversation history will be moved to the recycle bin. It stays recoverable there (7 days by default) and is then permanently deleted.",
			"confirm.warning": "Any running work in this session will be stopped first. Archived sessions are moved too. Its subagent sessions are moved with it.",
			"confirm.action": "Move to recycle bin",
			cancel: "Cancel",
			close: "Close",
			done: "Done",
			pending: "Moving\u2026",
			failed: "Delete failed: {message}",
			partial: "The session was moved to the recycle bin, but some cache files could not be cleaned yet (they may still be in use): {files}",
			memory: "The session was moved to the recycle bin, but its in-memory copy clears only after a Harness restart. It is kept hidden (archived) until then.",
			subagents: "{n} subagent session(s) were moved along with it.",
			trashed: "Moved to the recycle bin. Restore it from Settings \u2192 Recycle bin.",
			"trash.nav": "Recycle bin",
			"trash.title": "Recycle bin",
			"trash.desc": "Deleted sessions stay here for 7 days by default and are then permanently removed. Restoring brings back the whole batch, including its subagent sessions.",
			"trash.refresh": "Refresh",
			"trash.clear": "Empty recycle bin",
			"trash.restore": "Restore",
			"trash.purge": "Delete forever",
			"trash.empty": "The recycle bin is empty",
			"trash.emptyHint": "Deleted sessions will appear here and stay recoverable for 7 days.",
			"trash.count": "{n} batch(es)",
			"trash.sessions": "{n} session(s)",
			"trash.subagents": "{n} subagent(s)",
			"trash.remaining": "{d}d {h}h left",
			"trash.remainingSoon": "{h}h {m}m left",
			"trash.expired": "Due for cleanup",
			"trash.loadFailed": "Could not load the recycle bin: {message}",
			"trash.actionFailed": "Action failed: {message}",
			"trash.restoreConfirmTitle": "Restore this batch?",
			"trash.restoreConfirmDesc": "The session files are moved back and re-attached to the workspace recorded when they were deleted (if that workspace was removed, it is recreated from the recorded directory). The session becomes visible again; its cached title is regenerated automatically.",
			"trash.restoreConfirmAction": "Restore",
			"trash.purgeConfirmTitle": "Permanently delete this batch?",
			"trash.purgeConfirmDesc": "\u201c{title}\u201d and its stored conversation history will be permanently erased. This cannot be undone.",
			"trash.purgeConfirmAction": "Delete forever",
			"trash.clearConfirmTitle": "Empty the recycle bin?",
			"trash.clearConfirmDesc": "All {n} batch(es) in the recycle bin will be permanently erased. This cannot be undone.",
			"trash.clearConfirmAction": "Empty recycle bin",
			"trash.doneRestored": "Restored {n} session(s).",
			"trash.donePurged": "Batch permanently deleted.",
			"trash.doneCleared": "Recycle bin emptied ({n} batch(es)).",
			"trash.footer": "Stored at $DSH_HOME/storages/session-delete/trash/",
			"trash.workspace": "Workspace: {name}",
			"trash.deletedAt": "Deleted {time}",
			"trash.cancel": "Cancel"
		};
		const zh = {
			"menu.deleteSession": "移入回收站…",
			"confirm.title": "移入回收站？",
			"confirm.desc": "「{title}」及其已存储的对话记录将被移入回收站，默认保留 7 天，到期后自动永久删除；期间可在「设置 → 回收站」中恢复。",
			"confirm.warning": "会话中正在运行的工作将先被停止；已归档的会话同样会移入回收站。其子代理会话将一并移入。",
			"confirm.action": "移入回收站",
			cancel: "取消",
			close: "关闭",
			done: "完成",
			pending: "正在移入…",
			failed: "删除失败：{message}",
			partial: "会话已移入回收站，但部分缓存暂未能清理（可能仍被占用）：{files}",
			memory: "会话已移入回收站，但内存中的副本要到重启 Harness 后才会彻底消失；在此之前会保持隐藏（归档）。",
			subagents: "已连同 {n} 个子代理会话一并移入回收站。",
			trashed: "已移入回收站，可在「设置 → 回收站」中恢复。",
			"trash.nav": "回收站",
			"trash.title": "回收站",
			"trash.desc": "删除的会话默认在这里保留 7 天，到期自动永久删除。恢复会连同该批的子代理会话一起恢复。",
			"trash.refresh": "刷新",
			"trash.clear": "清空回收站",
			"trash.restore": "恢复",
			"trash.purge": "彻底删除",
			"trash.empty": "回收站是空的",
			"trash.emptyHint": "删除的会话会出现在这里，默认保留 7 天可恢复。",
			"trash.count": "{n} 批",
			"trash.sessions": "{n} 个会话",
			"trash.subagents": "含 {n} 个子代理",
			"trash.remaining": "剩余 {d} 天 {h} 小时",
			"trash.remainingSoon": "剩余 {h} 小时 {m} 分",
			"trash.expired": "即将清理",
			"trash.loadFailed": "读取回收站失败：{message}",
			"trash.actionFailed": "操作失败：{message}",
			"trash.restoreConfirmTitle": "恢复这批会话？",
			"trash.restoreConfirmDesc": "会话文件将搬回原路径并重新挂载到删除时所在的工作区，恢复后可见（原工作区已被删除时，会按记录的目录重建）；标题缓存由 DSH 自动重建。",
			"trash.restoreConfirmAction": "恢复",
			"trash.purgeConfirmTitle": "彻底删除这批会话？",
			"trash.purgeConfirmDesc": "「{title}」及其全部已存储的对话记录将被永久删除，此操作不可撤销。",
			"trash.purgeConfirmAction": "永久删除",
			"trash.clearConfirmTitle": "清空回收站？",
			"trash.clearConfirmDesc": "回收站中的 {n} 批会话将被永久删除，此操作不可撤销。",
			"trash.clearConfirmAction": "清空回收站",
			"trash.doneRestored": "已恢复 {n} 个会话。",
			"trash.donePurged": "已永久删除该批会话。",
			"trash.doneCleared": "回收站已清空（{n} 批）。",
			"trash.footer": "存放位置：$DSH_HOME/storages/session-delete/trash/",
			"trash.workspace": "原工作区：{name}",
			"trash.deletedAt": "删除于 {time}",
			"trash.cancel": "取消"
		};
		//#endregion

		//#region tiny observable store (getSnapshot/subscribe hook source)
		function createStore(initial) {
			let value = initial;
			const listeners = new Set();
			return {
				getSnapshot: () => value,
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				set: (next) => {
					if (Object.is(next, value)) return;
					value = next;
					for (const listener of [...listeners]) listener();
				}
			};
		}
		//#endregion

		//#region components
		/** The keyed `contextMenu.icon` glyph for the delete action. */
		function DeleteActionIcon() {
			return h(TrashIcon, { size: 14 });
		}

		/** The `shell.overlay` entry: nothing while no delete is requested. */
		function DeleteSessionDialog({ useDeleteRequest, settle, runDelete, t }) {
			const request = useDeleteRequest((pending) => pending);
			if (request === null) return null;
			return h(DeleteConfirmForm, { key: request.sessionId, request, settle, runDelete, t });
		}

		/**
		 * The confirmation to confirm only: confirming closes this dialog at once
		 * and lets the Host finish in the background, so the wait never shows.
		 * The outcome (a failure, or files/copies that outlive it) arrives as the
		 * shared toast from `runDelete`.
		 */
		function DeleteConfirmForm({ request, settle, runDelete, t }) {
			const close = () => {
				settle();
			};
			const confirm = () => {
				settle();
				runDelete(request.sessionId, request.displayTitle);
			};
			return h(Modal, {
				open: true,
				onClose: close,
				title: t("confirm.title"),
				closeLabel: t("close"),
				description: t("confirm.desc", { title: request.displayTitle || request.sessionId }),
				footer: h(
					React.Fragment,
					null,
					h(Button, { variant: "outline", "data-modal-autofocus": "", onClick: close }, t("cancel")),
					h(
						Button,
						{
							variant: "outline",
							className: "sd_dangerAction",
							onClick: confirm
						},
						t("confirm.action")
					)
				),
				children: h(
					"div",
					{ className: "sd_warning" },
					h("span", { className: "sd_warningIcon" }, h(WarningIcon, {})),
					h("p", null, t("confirm.warning"))
				)
			});
		}

		function formatBytes(bytes) {
			if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
			const units = ["B", "KB", "MB", "GB", "TB"];
			let value = bytes;
			let index = 0;
			while (value >= 1024 && index < units.length - 1) {
				value /= 1024;
				index += 1;
			}
			return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
		}

		function formatTime(ms) {
			try {
				const date = new Date(ms);
				const pad = (value) => String(value).padStart(2, "0");
				return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
			} catch {
				return "";
			}
		}

		function remainingText(expiresAt, now, t) {
			const left = expiresAt - now;
			if (!Number.isFinite(expiresAt) || left <= 0) return { text: t("trash.expired"), soon: true };
			const hours = Math.floor(left / 3600000);
			const days = Math.floor(hours / 24);
			if (days >= 1) {
				return { text: t("trash.remaining", { d: days, h: hours % 24 }), soon: days < 2 };
			}
			return { text: t("trash.remainingSoon", { h: hours, m: Math.floor((left % 3600000) / 60000) }), soon: true };
		}

		/** The `settings.section` page: recycle-bin batches with restore / purge / clear. */
		function TrashSettingsPage({
			t,
			notify,
			listTrash,
			restoreTrash,
			purgeTrash,
			clearTrash,
			refreshSessions,
			openRestoredSession
		}) {
			const [state, setState] = React.useState({ loading: true, error: null, batches: [] });
			const [busy, setBusy] = React.useState(false);
			const [confirm, setConfirm] = React.useState(null);
			const [now, setNow] = React.useState(() => Date.now());
			const api = React.useRef(null);
			api.current = { listTrash, restoreTrash, purgeTrash, clearTrash };

			const load = React.useCallback(() => {
				let alive = true;
				setState((prev) => ({ ...prev, loading: true, error: null }));
				Promise.resolve()
					.then(() => api.current.listTrash())
					.then(
						(batches) => {
							if (alive) setState({ loading: false, error: null, batches: Array.isArray(batches) ? batches : [] });
						},
						(reason) => {
							if (alive) {
								setState({
									loading: false,
									error: reason instanceof Error ? reason.message : String(reason),
									batches: []
								});
							}
						}
					);
				return () => {
					alive = false;
				};
			}, []);

			React.useEffect(() => {
				const cancel = load();
				const timer = setInterval(() => setNow(Date.now()), 30000);
				return () => {
					cancel();
					clearInterval(timer);
				};
			}, [load]);

			const runAction = async (kind, action) => {
				setConfirm(null);
				setBusy(true);
				setNow(Date.now());
				try {
					const result = await action();
					setBusy(false);
					if (result && result.ok === false) {
						const message = result.message ?? "unknown error";
						notify(t("trash.actionFailed", { message }), false);
						setState((prev) => ({ ...prev, error: message }));
						return;
					}
					if (kind === "restore") {
						// The restored session appears nowhere in the client session
						// store until it is refreshed from the Host: re-list sessions
						// FIRST so the row exists and is addressable...
						try {
							await refreshSessions?.();
						} catch (error) {
							console.warn("session-delete: refreshing the session list after restore failed:", error);
						}
						// ...then open it, which makes the Host load its log and rebuild
						// title/projection metadata, so the sidebar shows the row
						// immediately even when it was a cold, untitled session.
						try {
							if (typeof result?.sessionId === "string") openRestoredSession?.(result.sessionId);
						} catch (error) {
							console.warn("session-delete: opening the restored session failed:", error);
						}
						const done = t("trash.doneRestored", { n: result?.restored ?? 0 });
						notify(result?.message ? `${done} ${result.message}` : done, true);
					} else if (kind === "purge") {
						notify(t("trash.donePurged"), true);
					} else {
						notify(t("trash.doneCleared", { n: result?.purged ?? 0 }), true);
					}
					load();
				} catch (reason) {
					setBusy(false);
					const message = reason instanceof Error ? reason.message : String(reason);
					notify(t("trash.actionFailed", { message }), false);
					setState((prev) => ({ ...prev, error: message }));
				}
			};

			const onConfirm = () => {
				if (confirm === null) return;
				if (confirm.kind === "restore") runAction("restore", () => api.current.restoreTrash(confirm.batch.batchId));
				else if (confirm.kind === "purge") runAction("purge", () => api.current.purgeTrash(confirm.batch.batchId));
				else runAction("clear", () => api.current.clearTrash());
			};

			const batches = state.batches;
			const page = h(
				"div",
				{ className: "sd_trashPage" },
				h(
					"div",
					{ className: "sd_trashHead" },
					h("span", { className: "sd_trashHeadIcon" }, h(TrashIcon, { size: 18 })),
					h("h2", { className: "sd_trashTitle" }, t("trash.title")),
					batches.length > 0
						? h("span", { className: "sd_trashCount" }, t("trash.count", { n: batches.length }))
						: null,
					h(
						"span",
						{ className: "sd_trashActions" },
						h(
							"button",
							{
								type: "button",
								className: "sd_btn sd_btnGhost sd_btnSm",
								disabled: busy || state.loading,
								onClick: load
							},
							t("trash.refresh")
						),
						batches.length > 0
							? h(
									"button",
									{
										type: "button",
										className: "sd_btn sd_btnOutline sd_btnSm sd_dangerAction",
										disabled: busy,
										onClick: () => setConfirm({ kind: "clear" })
									},
									t("trash.clear")
								)
							: null
					)
				),
				h("p", { className: "sd_trashDesc" }, t("trash.desc")),
				state.error !== null
					? h("div", { className: "sd_trashErr" }, t("trash.loadFailed", { message: state.error }))
					: null,
				state.loading && batches.length === 0
					? h("div", { className: "sd_status" }, "\u2026")
					: batches.length === 0
						? h(
								"div",
								{ className: "sd_trashEmpty" },
								h(TrashIcon, { size: 22 }),
								h("div", null, t("trash.empty")),
								h("div", null, t("trash.emptyHint"))
							)
						: h(
								"div",
								{ className: "sd_trashList" },
								batches.map((batch) => {
									const remain = remainingText(batch.expiresAt, now, t);
									const parts = [t("trash.sessions", { n: batch.sessionCount })];
									if (batch.subagentCount > 0) parts.push(t("trash.subagents", { n: batch.subagentCount }));
									if (batch.workspaceTitle) {
										parts.push(t("trash.workspace", { name: batch.workspaceTitle }));
									}
									parts.push(formatBytes(batch.bytes));
									return h(
										"div",
										{ key: batch.batchId, className: "sd_trashRow" },
										h(
											"div",
											{ className: "sd_trashMain" },
											h("div", { className: "sd_trashName", title: batch.title }, batch.title),
											h("div", { className: "sd_trashMeta" }, parts.join(" \u00b7 "))
										),
										h("div", { className: "sd_trashWhen" }, t("trash.deletedAt", { time: formatTime(batch.deletedAt) })),
										h(
											"div",
											{ className: remain.soon ? "sd_trashRemain sd_trashRemainSoon" : "sd_trashRemain" },
											remain.text
										),
										h(
											"div",
											{ className: "sd_trashRowActions" },
											h(
												"button",
												{
													type: "button",
													className: "sd_btn sd_btnOutline sd_btnSm",
													disabled: busy,
													onClick: () => setConfirm({ kind: "restore", batch })
												},
												t("trash.restore")
											),
											h(
												"button",
												{
													type: "button",
													className: "sd_btn sd_btnGhost sd_btnSm sd_dangerAction",
													disabled: busy,
													onClick: () => setConfirm({ kind: "purge", batch })
												},
												t("trash.purge")
											)
										)
									);
								})
							),
				h("div", { className: "sd_trashFoot" }, t("trash.footer"))
			);

			if (confirm === null) return page;
			const isRestore = confirm.kind === "restore";
			const title = isRestore
				? t("trash.restoreConfirmTitle")
				: confirm.kind === "purge"
					? t("trash.purgeConfirmTitle")
					: t("trash.clearConfirmTitle");
			const description = isRestore
				? t("trash.restoreConfirmDesc")
				: confirm.kind === "purge"
					? t("trash.purgeConfirmDesc", { title: confirm.batch.title })
					: t("trash.clearConfirmDesc", { n: batches.length });
			const actionLabel = isRestore
				? t("trash.restoreConfirmAction")
				: confirm.kind === "purge"
					? t("trash.purgeConfirmAction")
					: t("trash.clearConfirmAction");
			return h(
				React.Fragment,
				null,
				page,
				h(Modal, {
					open: true,
					onClose: () => {
						if (!busy) setConfirm(null);
					},
					title,
					closeLabel: t("close"),
					description,
					footer: h(
						React.Fragment,
						null,
						h(
							Button,
							{ variant: "outline", "data-modal-autofocus": "", onClick: () => setConfirm(null) },
							t("trash.cancel")
						),
						h(
							Button,
							{ variant: "outline", className: isRestore ? "" : "sd_dangerAction", onClick: onConfirm },
							actionLabel
						)
					),
					children: null
				})
			);
		}

		//#endregion

		//#region mount
		const inject = ["remote", "slots", "locale", "contextMenus"];

		async function apply(ctx) {
			ctx.effect(() => insertStyles(CSS), "session-delete styles");
			ctx.effect(() => ctx.locale.register(NS, { en, zh }), "session-delete dictionaries");
			const t = ctx.locale.bind(NS);

			const deleteRequest = createStore(null);
			const requestDelete = (sessionId, displayTitle) => {
				deleteRequest.set({ sessionId, displayTitle: displayTitle ?? "" });
			};
			const settle = () => {
				deleteRequest.set(null);
			};
			/** The session currently shown in the main conversation panel, if any. */
			const currentMainSessionId = () => {
				try {
					const list = ctx.get("sessions")?.list?.getSnapshot?.();
					return Object.values(list?.byId ?? {}).find((entry) => (entry?.retainedBy?.mainView ?? 0) > 0)?.id;
				} catch {
					return undefined;
				}
			};
			const deleteSession = async (sessionId, displayTitle, signal) => {
				// Leaving the deleted Session first releases the main-view retain so
				// the Host can quiesce its writer before the files are removed. The
				// archive hop stops its running work and lands on the New Session
				// hero through the host's own clearMain, so no blank session is
				// created; the delete below removes the archived marker again.
				if (currentMainSessionId() === sessionId) {
					try {
						await ctx.get("uiWorkspace")?.archiveSession(sessionId, { stopActivity: true });
					} catch (reason) {
						console.warn("session-delete: clearing the main view before delete failed:", reason);
					}
				}
				// The mounted namespace is the Cordis service `remote.sessionDelete`;
				// property access would require it in `inject`, so read it through
				// `ctx.get()`, which is the inject-free lookup.
				const remote = ctx.get("remote.sessionDelete");
				if (remote === undefined || typeof remote.delete !== "function") {
					throw new Error("session-delete: the remote.sessionDelete namespace is not mounted");
				}
				const request = { sessionId, stopActivity: true };
				if (typeof displayTitle === "string" && displayTitle !== "") request.displayTitle = displayTitle;
				const response = await remote.delete(request, signal);
				if (!response.ok) throw response.error;
				const result = response.value;
				if (!result.ok) throw new Error(result.message ?? `session ${result.sessionId} was not found`);
				return result;
			};

			// Confirming closes the dialog at once: the Host work continues here and
			// reports through the shared toast. A clean delete stays silent because
			// the row disappears; only a failure or a leftover is announced.
			const { notify } = ctx.contextMenus;
			const remoteCall = async (method, request, signal) => {
				const remote = ctx.get("remote.sessionDelete");
				if (remote === undefined || typeof remote[method] !== "function") {
					throw new Error(`session-delete: the remote.sessionDelete.${method} method is not mounted`);
				}
				const response = await remote[method](request, signal);
				if (!response.ok) throw response.error;
				return response.value;
			};
			const listTrash = async () => {
				const value = await remoteCall("list", {});
				return Array.isArray(value?.batches) ? value.batches : [];
			};
			const restoreTrash = (batchId) => remoteCall("restore", { batchId });
			const purgeTrash = (batchId) => remoteCall("purge", { batchId });
			const clearTrash = () => remoteCall("clear", {});
			const refreshSessions = async () => {
				const sessions = ctx.get("sessions");
				if (sessions !== undefined && typeof sessions.refresh === "function") await sessions.refresh();
			};
			const openRestoredSession = (sessionId) => {
				const ui = ctx.get("uiWorkspace");
				if (ui !== undefined && typeof ui.openSession === "function") ui.openSession(sessionId);
			};
			const runDelete = (sessionId, displayTitle) => {
				deleteSession(sessionId, displayTitle).then(
					async (result) => {
						// The client session store can still hold the removed row
						// (it would show up under "Ungrouped" after a refresh);
						// re-list sessions so the row disappears everywhere.
						try {
							await refreshSessions();
						} catch (error) {
							console.warn("session-delete: refreshing the session list after delete failed:", error);
						}
						const notes = [];
						if (result.trashed !== false) notes.push(t("trashed"));
						if (result.subagentsRemoved > 0) notes.push(t("subagents", { n: result.subagentsRemoved }));
						if (result.filesRemaining.length > 0)
							notes.push(t("partial", { files: result.filesRemaining.join(", ") }));
						if (result.memoryResident) notes.push(t("memory"));
						notify(notes.join(" "), true);
					},
					(reason) => {
						const message = reason instanceof Error ? reason.message : String(reason);
						notify(t("failed", { message }), false);
					}
				);
			};

			// The Session family's context menu (row "..." button and right-click)
			// renders one native data action for us. The overlay owns ordering,
			// keyboard movement, dismissal and the danger styling.
			ctx.effect(
				() =>
					ctx.contextMenus.register({
						id: "dsh-session-delete.delete",
						target: "session",
						order: 500,
						resolve: ({ sessionId, displayTitle }) => [
							{
								id: "delete",
								label: t("menu.deleteSession"),
								icon: { key: "dsh-session-delete.delete" },
								danger: true,
								separatorBefore: true,
								run: () => {
									requestDelete(sessionId, displayTitle);
								}
							}
						]
					}),
				"session-delete menu action"
			);
			// The action carries an icon key; the overlay dispatches this keyed slot
			// for its glyph.
			ctx.effect(
				() =>
					ctx.slots.inject("contextMenu.icon", () =>
						ctx.slots.register(
							{ name: "contextMenu.icon", key: "dsh-session-delete.delete" },
							DeleteActionIcon
						)
					),
				"session-delete menu icon"
			);
			ctx.effect(
				() =>
					ctx.slots.inject("shell.overlay", () =>
						ctx.slots.register(
							{
								name: "shell.overlay",
								id: "session-delete-confirm",
								order: 40,
								locale: NS,
								inject: () => ({
									hooks: { deleteRequest },
									settle,
									runDelete
								})
							},
							DeleteSessionDialog
						)
					),
				"session-delete confirm dialog"
			);
			ctx.effect(
				() =>
					ctx.slots.inject("settings.section", () =>
						ctx.slots.register(
							{
								name: "settings.section",
								id: "session-delete-trash",
								order: 30,
								label: () => t("trash.nav"),
								inject: () => ({
									t,
									notify,
									listTrash,
									restoreTrash,
									purgeTrash,
									clearTrash,
									refreshSessions,
									openRestoredSession
								})
							},
							TrashSettingsPage
						)
					),
				"session-delete recycle-bin settings"
			);

			const unmountRemote = await ctx.remote.$mount(TYPERT_REMOTE);
			ctx.effect(() => unmountRemote, "session-delete remote");
		}

		return { inject, apply };
		//#endregion
	}
});
