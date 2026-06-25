  function eBp(e9) {
    if (e9 === null) return Rc("Session resumed", "suggestion");
    let t3 = e9 instanceof lb ? e9.formattedMessage : e9.message;
    return Rc(`Session resumed without branch: ${t3}`, "warning");
  }
  function tBp() {
    return Pn({ content: `This session is being continued from another machine. Application state may have changed. The updated working directory is ${yr()}`, isMeta: true });
  }
  async function rBp(e9, t3) {
    let n = Ps(e9, 75), r10 = "claude/task";
    try {
      let o5 = nBp.replace("{description}", e9), i = (await pF({ systemPrompt: Lc([]), userPrompt: o5, outputFormat: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" }, branch: { type: "string" } }, required: ["title", "branch"], additionalProperties: false } }, signal: t3, options: { querySource: "teleport_generate_title", agents: [], isNonInteractiveSession: false, hasAppendSystemPrompt: false, mcpTools: [], agentContext: kf() } })).message.content[0];
      if (i?.type !== "text") return { title: n, branchName: "claude/task" };
      let a = wa(e4(i.text), false), l = A.object({ title: A.string(), branch: A.string() }).safeParse(a);
      if (l.success) return { title: l.data.title || n, branchName: l.data.branch || "claude/task" };
      return { title: n, branchName: "claude/task" };
    } catch (o5) {
      return T(`Error generating title and branch: ${He(o5)}`, { level: "error" }), { title: n, branchName: "claude/task" };
    }
  }
  async function vgo() {
    if (!await $Ne({ ignoreUntracked: true })) throw W("tengu_teleport_error_git_not_clean", {}), new lb("Git working directory is not clean. Please commit or stash your changes before using --teleport.", Et.red(`Error: Git working directory is not clean. Please commit or stash your changes before using --teleport.
`));
  }
  async function oBp(e9) {
    let t3 = e9 ? ["fetch", "origin", `${e9}:${e9}`] : ["fetch", "origin"], n = jq(), { code: r10, stderr: o5 } = await Fn(_o(), t3, { env: n });
    if (r10 !== 0) if (e9 && o5.includes("refspec")) {
      T(`Specific branch fetch failed, trying to fetch ref: ${e9}`);
      let { code: s, stderr: i } = await Fn(_o(), ["fetch", "origin", e9], { env: n });
      if (s !== 0) T(`Failed to fetch from remote origin: ${i}`, { level: "error" });
    } else T(`Failed to fetch from remote origin: ${o5}`, { level: "error" });
  }
  async function sBp(e9) {
    let { code: t3 } = await Fn(_o(), ["rev-parse", "--abbrev-ref", `${e9}@{upstream}`]);
    if (t3 === 0) {
      T(`Branch '${e9}' already has upstream set`);
      return;
    }
    let { code: n } = await Fn(_o(), ["rev-parse", "--verify", `origin/${e9}`]);
    if (n === 0) {
      T(`Setting upstream for '${e9}' to 'origin/${e9}'`);
      let { code: r10, stderr: o5 } = await Fn(_o(), ["branch", "--set-upstream-to", `origin/${e9}`, e9]);
      if (r10 !== 0) T(`Failed to set upstream for '${e9}': ${o5}`);
      else T(`Successfully set upstream for '${e9}'`);
    } else T(`Remote branch 'origin/${e9}' does not exist, skipping upstream setup`);
  }
  async function iBp(e9) {
    let { code: t3, stderr: n } = await Fn(_o(), ["checkout", e9]);
    if (t3 !== 0) {
      T(`Local checkout failed, trying to checkout from origin: ${n}`);
      let r10 = await Fn(_o(), ["checkout", "-b", e9, "--track", `origin/${e9}`]);
      if (t3 = r10.code, n = r10.stderr, t3 !== 0) {
        T(`Remote checkout with -b failed, trying without -b: ${n}`);
        let o5 = await Fn(_o(), ["checkout", "--track", `origin/${e9}`]);
        t3 = o5.code, n = o5.stderr;
      }
    }
    if (t3 !== 0) throw W("tengu_teleport_error_branch_checkout_failed", {}), new lb(`Failed to checkout branch '${e9}': ${n}`, Et.red(`Failed to checkout branch '${e9}'
`));
    await sBp(e9);
  }
  async function lGn() {
    let { stdout: e9 } = await Fn(_o(), ["branch", "--show-current"]);
    return e9.trim();
  }
  function yGt(e9, t3) {
    return [...gGt(e9), tBp(), eBp(t3)];
  }
  async function _Gt(e9) {
    try {
      let t3 = await lGn();
      if (T(`Current branch before teleport: '${t3}'`), e9) {
        if (!Aoe(e9)) throw new lb(`Invalid branch name from cloud session: ${e9}`, Et.red(`Invalid branch name from cloud session
`));
        T(`Switching to branch '${e9}'...`), await oBp(e9), await iBp(e9);
        let r10 = await lGn();
        T(`Branch after checkout: '${r10}'`);
      } else T("No branch specified, staying on current branch");
      return { branchName: await lGn(), branchError: null };
    } catch (t3) {
      let n = await lGn(), r10 = fo(t3);
      return { branchName: n, branchError: r10 };
    }
  }
  async function uGn(e9) {
    let t3 = await F$(), n = t3 ? `${t3.owner}/${t3.name}` : null, r10 = e9.session_context.sources.find((c) => c.type === "git_repository");
    if (!r10?.url) return T(n ? "Session has no associated repository, proceeding without validation" : "Session has no repo requirement and not in git directory, proceeding"), { status: "no_repo_required" };
    let o5 = _se(r10.url), s = o5 ? `${o5.owner}/${o5.name}` : PNe(r10.url);
    if (!s) return { status: "no_repo_required" };
    if (T(`Session is for repository: ${s}, current repo: ${n ?? "none"}`), !n) return { status: "not_in_repo", sessionRepo: s, sessionHost: o5?.host, currentRepo: null };
    let i = (c) => c.replace(/:\d+$/, ""), a = n.toLowerCase() === s.toLowerCase(), l = !t3 || !o5 || i(t3.host.toLowerCase()) === i(o5.host.toLowerCase());
    if (a && l) return { status: "match", sessionRepo: s, currentRepo: n };
    return { status: "mismatch", sessionRepo: s, currentRepo: n, sessionHost: o5?.host, currentHost: t3?.host };
  }
  async function kWe(e9, t3) {
    if (!jl()) throw Error("Cloud sessions are only available on the first-party Anthropic API provider.");
    if (!Cs("allow_remote_sessions")) throw Error("Cloud sessions are disabled by your organization's policy.");
    T(`Resuming code session ID: ${e9}`);
    try {
      let n = Vs()?.accessToken;
      if (!n) throw W("tengu_teleport_resume_error", { error_type: Ve("no_access_token") }), Error("Claude Code web sessions require authentication with a Claude.ai account. API key authentication is not sufficient. Please run /login to authenticate, or check your authentication status with /status.");
      let r10 = await t2();
      if (!r10) throw W("tengu_teleport_resume_error", { error_type: Ve("no_org_uuid") }), Error("Unable to get organization UUID for constructing session URL");
      t3?.("validating");
      let o5 = await Qge(e9), s = await uGn(o5);
      switch (s.status) {
        case "match":
        case "no_repo_required":
          break;
        case "not_in_repo": {
          W("tengu_teleport_error_repo_not_in_git_dir_sessions_api", { sessionId: Tr(e9) });
          let i = s.sessionHost && s.sessionHost.toLowerCase() !== "github.com" ? `${s.sessionHost}/${s.sessionRepo}` : s.sessionRepo;
          throw new lb(`You must run claude --teleport ${e9} from a checkout of ${i}.`, Et.red(`You must run claude --teleport ${e9} from a checkout of ${Et.bold(i)}.
`));
        }
        case "mismatch": {
          W("tengu_teleport_error_repo_mismatch_sessions_api", { sessionId: Tr(e9) });
          let i = s.sessionHost && s.currentHost && s.sessionHost.replace(/:\d+$/, "").toLowerCase() !== s.currentHost.replace(/:\d+$/, "").toLowerCase(), a = i ? `${s.sessionHost}/${s.sessionRepo}` : s.sessionRepo, l = i ? `${s.currentHost}/${s.currentRepo}` : s.currentRepo;
          throw new lb(`You must run claude --teleport ${e9} from a checkout of ${a}.
This repo is ${l}.`, Et.red(`You must run claude --teleport ${e9} from a checkout of ${Et.bold(a)}.
This repo is ${Et.bold(l)}.
`));
        }
        case "error":
          throw new lb(s.errorMessage || "Failed to validate session repository", Et.red(`Error: ${s.errorMessage || "Failed to validate session repository"}
`));
        default: {
          let i = s.status;
          throw Error(`Unhandled repo validation status: ${i}`);
        }
      }
      return await KWa(e9, r10, n, t3, o5);
    } catch (n) {
      if (n instanceof lb) throw n;
      let r10 = fo(n);
      throw T(`Failed to resume teleport session ${e9}: ${r10.message}`, { level: "error" }), W("tengu_teleport_resume_error", { error_type: Ve("resume_session_id_catch") }), new lb(r10.message, Et.red(`Error: ${r10.message}
`));
    }
  }
  async function aBp(e9, t3) {
    let n = LWa(await tgo(), t3);
    if (n.size > 0) W("tengu_teleport_errors_detected", { error_types: Array.from(n).join(","), errors_ignored: Array.from(t3).join(",") }), await new Promise((r10) => {
      e9.render(cGn.jsx(PH, { children: cGn.jsx(MA, { children: cGn.jsx(q4n, { errorsToIgnore: t3, onComplete: () => {
        W("tengu_teleport_errors_resolved", { error_types: Array.from(n).join(",") }), r10();
      } }) }) }));
    });
  }
  function qWa(e9, t3, n) {
    if (W("tengu_ccr_session_link", { ccr_session_id: e9, source: Me(t3) }), n.project && !ag().hasUsedRemoteSession) TH((r10) => r10.hasUsedRemoteSession ? r10 : { ...r10, hasUsedRemoteSession: true });
    if (n.global && !Rt().hasRemoteEnvironment) gn((r10) => r10.hasRemoteEnvironment ? r10 : { ...r10, hasRemoteEnvironment: true });
  }
  function Ago(e9) {
    if (typeof e9 !== "string" || e9 === "") return;
    switch (e9) {
      case "authentication_error":
      case "invalid_request_error":
      case "permission_error":
      case "api_error":
      case "not_found_error":
      case "rate_limit_error":
      case "billing_error":
      case "overloaded_error":
      case "request_too_large":
        return e9;
      default:
        return "other";
    }
  }
  function Tgo(e9) {
    if (typeof e9 !== "string" || e9 === "") return;
    switch (e9) {
      case "github_repo_access_denied":
      case "environment_not_found":
      case "monorepo_source_required":
      case "monorepo_env_required":
      case "model_not_available_for_org":
      case "invalid_set_model_request":
      case "org_storage_quota_exceeded":
        return e9;
      default:
        return "other";
    }
  }
  async function wgo(e9, t3) {
    await aBp(e9, /* @__PURE__ */ new Set(["needsGitStash"]));
    let r10, o5 = await w5({ initialMessage: t3.description, initialMessageUuid: t3.descriptionUuid, signal: t3.signal, source: t3.source, branchName: t3.branchName, permissionMode: t3.permissionMode, environmentVariables: t3.environmentVariables, poolId: t3.poolId, allowBundle: true, onBundleFail: (s, i) => {
      switch (i) {
        case "env_create":
          r10 = "env_create_failed";
          break;
        case "bundle":
          r10 = "bundle_failed";
          break;
        default: {
          let a = i;
        }
      }
      process.stderr.write(`
${s}
`);
    }, onCreateFail: (s, i) => {
      r10 = i, process.stderr.write(`
${s}
`);
    } });
    if (o5) return { ok: true, session: o5 };
    return { ok: false, failReason: r10 ?? (t3.signal.aborted ? "aborted" : "unknown") };
  }
  async function KWa(e9, t3, n, r10, o5) {
    let s = Date.now();
    try {
      T(`[teleport] Starting fetch for session: ${e9}`), r10?.("fetching_logs");
      let i = Date.now(), a;
      if (yRe()) {
        let { readStoredTrustedDeviceToken: p } = await Promise.resolve().then(() => ($7(), K1n));
        a = await p();
      }
      let l = await G5a(e9, n, t3, a);
      if (l === null) T("[teleport] v2 endpoint returned null, trying session-ingress"), l = await j5a(e9, n, t3);
      if (T(`[teleport] Session logs fetched in ${Date.now() - i}ms`), l === null) throw Error("Failed to fetch session logs");
      let c = Date.now(), u = l.filter((p) => I5(p) && !p.isSidechain);
      T(`[teleport] Filtered ${l.length} entries to ${u.length} messages in ${Date.now() - c}ms`), r10?.("fetching_branch");
      let d = o5 ? hTn(o5) : void 0;
      if (d) T(`[teleport] Found branch: ${d}`);
      return T(`[teleport] Total teleportFromSessionsAPI time: ${Date.now() - s}ms`), { log: u, branch: d };
    } catch (i) {
      if (i instanceof lb) throw i;
      let a = fo(i);
      if (go.isAxiosError(i) && i.response?.status === 404) throw W("tengu_teleport_error_session_not_found_404", { sessionId: Tr(e9) }), new lb(`${e9} not found.
Run /status in Claude Code to check your account.`, `${e9} not found.
${Et.dim("Run /status in Claude Code to check your account.")}`);
      throw xe(a), Error(`Failed to fetch session from Sessions API: ${a.message}`);
    }
  }
  function dGn() {
    return Vs()?.accessToken ?? (rt(process.env.CLAUDE_CODE_REMOTE) ? process.env.CLAUDE_CODE_OAUTH_TOKEN || RV() || void 0 : void 0);
  }
  async function hRe(e9, t3 = null, n) {
    if (!jl()) throw Error("Cloud sessions are only available on the first-party Anthropic API provider.");
    await Og();
    let r10 = dGn();
    if (!r10) throw Error("No access token for polling");
    let o5 = rE(r10), s = `${ks().BASE_API_URL}/v1/code/sessions/${e9}/events`, i = 50, a = [], l = t3;
    for (let p = 0; p < i; p++) {
      let f = await gTn(s, { headers: o5, params: { sort_order: "asc", ...l && { cursor: l } }, timeout: 3e4 });
      if (f.status !== 200) throw Error(`Failed to fetch session events: ${f.statusText}`);
      let m = f.data;
      if (!m?.data || !Array.isArray(m.data)) throw Error("Invalid events response");
      for (let g of m.data) {
        let h = g?.sequence_num;
        if (h !== void 0) l = String(h);
        let y = g?.payload;
        if (y && typeof y === "object" && "type" in y) {
          if (y.type === "env_manager_log" || y.type === "control_response") continue;
          if ("session_id" in y) a.push(y);
        }
      }
      if (!m.next_cursor) break;
    }
    if (n?.skipMetadata) return { newEvents: a, lastEventId: l };
    let c, u, d;
    try {
      let p = await Qge(e9, { accessToken: r10 });
      c = hTn(p), u = p.session_status;
    } catch (p) {
      d = He(p), T(`teleport: failed to fetch session ${e9} metadata: ${p}`, { level: "warn" });
    }
    return { newEvents: a, lastEventId: l, branch: c, sessionStatus: u, metadataFetchError: d };
  }
  async function Cgo(e9, t3) {
    if (!jl()) throw Error("Cloud sessions are only available on the first-party Anthropic API provider.");
    let n = 1e3, r10 = 18e5, o5 = 5, s = 10, i = null, a, l, c = 0, u = 0, d = 0, p = false, f = Date.now();
    while (Date.now() - f < r10) {
      if (t3?.aborted) throw Error("Workflow aborted");
      let h = await hRe(e9, i);
      i = h.lastEventId;
      for (let y of h.newEvents) if (y.type === "assistant") {
        a = y;
        for (let b of y.message.content) if (b.type === "tool_use") c++;
      } else if (y.type === "result") l = y;
      if (h.sessionStatus === "archived") {
        p = true;
        break;
      }
      if (h.sessionStatus === "requires_action") throw Error(`Cloud session ${e9} entered 'requires_action' (likely a permission prompt) with no client to answer it. Ensure the cloud agent's allowed_tools cover what it needs, or set a permissive mode.`);
      if (h.sessionStatus === void 0) {
        if (d++, d >= s) throw Error(`Cloud session ${e9}: fetchSession failed ${s} times in a row (last error: ${h.metadataFetchError ?? "unknown"}). Bailing instead of polling to the 30-min timeout.`);
      } else d = 0;
      if (h.sessionStatus === "idle" && h.newEvents.length === 0) {
        if (u++, u >= o5) {
          p = true;
          break;
        }
      } else u = 0;
      await Gn(n, t3);
    }
    if (!p) throw Error(`Cloud session ${e9} timed out after ${r10 / 6e4} min`);
    let m = a && a.type === "assistant" ? Zl(a.message.content, `
`) : "", g = l && l.type === "result" ? l : void 0;
    return { text: m, structuredOutput: g?.subtype === "success" ? g.structured_output : void 0, resultSubtype: g?.subtype, usage: g?.usage, totalCostUsd: g?.total_cost_usd, modelUsage: g?.modelUsage, numTurns: g?.num_turns, toolCalls: c };
  }
  function zWa(e9) {
    let t3 = [];
    if (e9.permissionMode) t3.push({ type: "event", data: { type: "control_request", request_id: `set-mode-${vpt.randomUUID()}`, request: { subtype: "set_permission_mode", mode: e9.permissionMode, ultraplan: e9.ultraplan } } });
    if (!kr() && bnt()) t3.push({ type: "event", data: { type: "control_request", request_id: `apply-flag-settings-${vpt.randomUUID()}`, request: { subtype: "apply_flag_settings", settings: { viewMode: "focus" } } } });
    if (typeof e9.initialMessage === "string" ? e9.initialMessage : e9.initialMessage && e9.initialMessage.length > 0) t3.push({ type: "event", data: { uuid: e9.initialMessageUuid ?? vpt.randomUUID(), session_id: "", type: "user", parent_tool_use_id: null, message: { role: "user", content: e9.initialMessage } } });
    return t3;
  }
  function lBp(e9) {
    if (typeof e9 === "string") return e9;
    if (!e9) return "";
    return e9.filter((t3) => t3.type === "text" && typeof t3.text === "string").map((t3) => t3.text).join(" ");
  }
  async function w5(e9) {
    let { initialMessage: t3, signal: n } = e9, r10 = e9.cwd ?? Pt();
    if (!Cs("allow_remote_sessions")) return e9.onCreateFail?.("Cloud sessions are disabled by your organization's policy.", "policy_denied"), null;
    if (!jl()) return e9.onCreateFail?.("Cloud sessions are only available on the first-party Anthropic API provider.", "not_first_party"), null;
    try {
      await Og();
      let o5 = dGn();
      if (!o5) {
        let V = "Cloud sessions require a claude.ai login. Run /login to authenticate." + (rt(process.env.CLAUDE_CODE_REMOTE) ? ` (in CCR: env=${process.env.CLAUDE_CODE_OAUTH_TOKEN ? "set" : "unset"}, fd=${process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ? "set" : "unset"})` : "");
        return xe(Error(V)), e9.onCreateFail?.(V, "no_access_token"), null;
      }
      let s = await t2();
      if (!s) {
        let V = "Unable to get organization UUID for cloud session creation" + (rt(process.env.CLAUDE_CODE_REMOTE) ? ` (in CCR: CLAUDE_CODE_ORGANIZATION_UUID=${process.env.CLAUDE_CODE_ORGANIZATION_UUID ? "set" : "unset"})` : "");
        return xe(Error(V)), e9.onCreateFail?.(V, "no_org_uuid"), null;
      }
      let i = { ...e9.environmentVariables };
      if (delete i.CLAUDE_CODE_OAUTH_TOKEN, e9.environmentId) {
        let V = `${ks().BASE_API_URL}/v1/sessions`, G = { ...rE(o5), "anthropic-beta": "ccr-byoc-2025-07-29", "x-organization-uuid": s }, q = null, X = null;
        if (e9.useBundle) {
          let Z = await Ego({ oauthToken: o5, sessionId: It(), baseUrl: ks().BASE_API_URL }, { signal: n, baseRef: e9.bundleBaseRef });
          if (!Z.success) {
            if (T(`Bundle upload failed: ${Z.error}`, { level: "error" }), Z.failReason !== "too_large") e9.onBundleFail?.(Z.error, "bundle");
            return null;
          }
          X = Z.fileId, W("tengu_teleport_bundle_mode", { size_bytes: Z.bundleSizeBytes, scope: Me(Z.scope), has_wip: Z.hasWip, reason: Ve("explicit_env_bundle") });
        } else if (e9.sourceUrl) q = { type: "git_repository", url: e9.sourceUrl, revision: e9.branchName };
        else {
          let Z = await F$();
          if (Z) q = { type: "git_repository", url: `https://${Z.host}/${Z.owner}/${Z.name}`, revision: e9.branchName };
        }
        let z = { title: e9.title || e9.description || "Remote task", events: zWa({ initialMessage: t3, initialMessageUuid: e9.initialMessageUuid, permissionMode: e9.permissionMode, ultraplan: e9.ultraplan }), session_context: { sources: q ? [q] : [], ...X && { seed_bundle_file_id: X }, outcomes: [], environment_variables: i, ...e9.model && { model: e9.model }, ...e9.appendSystemPrompt && { append_system_prompt: e9.appendSystemPrompt }, ...e9.outputSchema && { output_schema: e9.outputSchema } }, ...O2t(e9.environmentId), ...e9.tags && { tags: e9.tags } };
        T(`[teleportToRemote] explicit env ${e9.environmentId}, ${Object.keys(i).length} env vars, ${X ? `bundle=${X}` : `source=${q?.url ?? "none"}@${e9.branchName ?? "default"}`}`);
        let K = await go.post(V, z, { headers: G, signal: n, validateStatus: (Z) => Z < 500 });
        if (K.status !== 200 && K.status !== 201) {
          let Z = `CreateSession ${K.status}: ${Re(K.data)}`, te = K.data;
          if ([401, 403, 429].includes(K.status) || te?.error?.reason === "github_repo_access_denied") T(`[teleportToRemote] ${Z}`, { level: "error" });
          else {
            let ne = (se) => se && /^[a-z][a-z0-9_]*$/.test(se) ? se : void 0;
            xe(Error(`[type=${ne(te?.error?.type)},reason=${ne(te?.error?.reason)}] ${Z}`));
          }
          return e9.onCreateFail?.(te?.error?.message || `${K.status} ${K.statusText || ""}`.trim(), "create_request_failed", { status: K.status, serverType: Ago(te?.error?.type), serverReason: Tgo(te?.error?.reason) }), null;
        }
        let J = K.data;
        if (!J || typeof J.id !== "string") return xe(Error(`No session id in response: ${Re(K.data)}`)), e9.onCreateFail?.("Server returned a malformed session response (no session id)", "malformed_response"), null;
        return qWa(J.id, e9.source, { project: false, global: false }), { id: J.id, title: J.title || z.title };
      }
      let a = e9.poolId ?? Go()?.remote?.defaultEnvironmentId, l = U1n(a);
      T("[teleport] phase: env-select");
      let c = l ? [] : await Bte(o5);
      if (!l && c.length === 0) try {
        c = [await Cct(void 0, n, o5)], T("[teleportToRemote] Auto-created default cloud env");
      } catch (V) {
        return T(`[teleportToRemote] auto-create env failed: ${He(V)}`, { level: "warn" }), e9.onBundleFail?.("Could not create a cloud environment. Set one up at https://claude.ai/code/onboarding?magic=env-setup", "env_create"), null;
      }
      T(`Available environments: ${c.map((V) => `${V.environment_id} (${V.name}, ${V.kind})`).join(", ")}`);
      let u = a, d = u ? c.find((V) => V.environment_id === u) : void 0, p = c.find((V) => V.kind === "anthropic_cloud");
      if (!l && e9.useDefaultEnvironment && !d && !p) {
        if (T(`No configured default or anthropic_cloud in env list (${c.length} envs); retrying fetchEnvironments`), c = await Bte(o5), d = u ? c.find((V) => V.environment_id === u) : void 0, p = c.find((V) => V.kind === "anthropic_cloud"), !d && !p) {
          let V = `No configured default or anthropic_cloud environment available after retry (got: ${c.map((G) => `${G.name} (${G.kind})`).join(", ")}${u ? `; configured default ${u} not in list` : ""})`;
          return T(`[teleportToRemote] ${V}. Silent byoc fallthrough would launch into a dead env \u2014 fail fast instead.`, { level: "error" }), e9.onCreateFail?.(V, "no_default_env"), null;
        }
      }
      let f = l ? void 0 : d || p || c.find((V) => V.kind !== "bridge") || c[0];
      if (!f && !l) return xe(Error("No environments available for session creation")), e9.onCreateFail?.("No environments available for session creation", "no_environments"), null;
      if (u && f) {
        let V = f.environment_id === u;
        T(V ? `Using configured default environment: ${u}` : `Configured default environment ${u} not found, using first available`);
      }
      let m = l ? u : f.environment_id;
      T(f ? `Selected environment: ${m} (${f.name}, ${f.kind})` : `Selected environment: ${m}`);
      let g = null, h = null, y = null;
      if (e9.sourceUrl) g = { type: "git_repository", url: e9.sourceUrl, revision: e9.branchName };
      T("[teleport] phase: branch-detect");
      let b = g ? null : await F$(e9.cwd), _, S;
      if (e9.title && e9.reuseOutcomeBranch) _ = e9.title, S = e9.reuseOutcomeBranch;
      else {
        let V = await rBp(e9.description || lBp(t3) || "Background task", n);
        _ = e9.title || V.title, S = e9.reuseOutcomeBranch || V.branchName;
      }
      let H = false, v = e9.sourceUrl ? "explicit_source_url" : "no_git_at_all", I = _u(r10), x = l || f?.kind === "byoc", C = e9.allowBundle && !x && rt(process.env.CCR_FORCE_BUNDLE), k = e9.allowBundle && !x && I !== null && (rt(process.env.CCR_ENABLE_BUNDLE) || await cB("tengu_ccr_bundle_seed_enabled"));
      if (b && !C) if (x) H = true, v = "byoc_env_skip_preflight";
      else if (b.host === "github.com") H = await LGe(b.owner, b.name, n), v = H ? "github_preflight_ok" : "github_preflight_failed";
      else H = true, v = "ghes_optimistic";
      else if (C) v = "forced_bundle";
      else if (I) v = "no_github_remote";
      if (!H && !k && b) H = true;
      if (H && b) {
        let { host: V, owner: G, name: q } = b, X = e9.branchName ?? await TR() ?? void 0;
        T(`[teleportToRemote] Git source: ${V}/${G}/${q}, revision: ${X ?? "none"}`), g = { type: "git_repository", url: `https://${V}/${G}/${q}`, revision: X, ...e9.reuseOutcomeBranch && { allow_unrestricted_git_push: true } }, h = { type: "git_repository", git_info: { type: "github", repo: `${G}/${q}`, branches: [S] } };
      }
      if (!g && k) {
        T("[teleport] phase: bundle-upload"), T(`[teleportToRemote] Bundling (reason: ${v})`);
        let V = await Ego({ oauthToken: o5, sessionId: It(), baseUrl: ks().BASE_API_URL }, { signal: n });
        if (!V.success) {
          T(`Bundle upload failed: ${V.error}`, { level: "error" });
          let G = b ? ". Please setup GitHub on https://claude.ai/code" : "", q;
          switch (V.failReason) {
            case "empty_repo":
              q = 'Repository has no commits \u2014 run `git add . && git commit -m "initial"` then retry';
              break;
            case "too_large":
              q = `Repo is too large to teleport${G}`;
              break;
            case "git_error":
              q = `Failed to create git bundle (${V.error})${G}`;
              break;
            case "stash_failed":
            case "no_changes":
              q = V.error;
              break;
            case void 0:
              q = `Bundle upload failed: ${V.error}${G}`;
              break;
            default: {
              let X = V.failReason;
              q = `Bundle upload failed: ${V.error}`;
            }
          }
          return e9.onBundleFail?.(q, "bundle"), null;
        }
        y = V.fileId, W("tengu_teleport_bundle_mode", { size_bytes: V.bundleSizeBytes, scope: Me(V.scope), has_wip: V.hasWip, reason: Me(v) });
      }
      if (W("tengu_teleport_source_decision", { reason: Me(v), path: Ve(g ? "github" : y ? "bundle" : "empty") }), !g && !y) {
        if (x) {
          let V = `The selected environment "${f?.name ?? m}" requires a git source, but no GitHub remote was detected. Check that \`git remote get-url origin\` returns a GitHub URL.`;
          return T(`[teleportToRemote] ${V} (byoc env, sourceReason=${v})`, { level: "error" }), e9.onCreateFail?.(V, "byoc_no_git_source"), null;
        }
        T("[teleportToRemote] No repository detected \u2014 session will have an empty sandbox");
      }
      let R = `${ks().BASE_API_URL}/v1/sessions`, P = { ...rE(o5), "anthropic-beta": "ccr-byoc-2025-07-29", "x-organization-uuid": s }, $ = { sources: g ? [g] : [], ...y && { seed_bundle_file_id: y }, outcomes: h ? [h] : [], model: e9.model ?? Ss(), ...e9.reuseOutcomeBranch && { reuse_outcome_branches: true }, ...e9.githubPr && { github_pr: e9.githubPr }, ...Object.keys(i).length > 0 && { environment_variables: i }, ...e9.appendSystemPrompt && { append_system_prompt: e9.appendSystemPrompt }, ...e9.outputSchema && { output_schema: e9.outputSchema } }, D = zWa({ initialMessage: t3, initialMessageUuid: e9.initialMessageUuid, permissionMode: e9.permissionMode, ultraplan: e9.ultraplan }), M = { title: e9.ultraplan ? `ultraplan: ${_}` : _, events: D, session_context: $, ...O2t(m), ...e9.tags && { tags: e9.tags } };
      T(`Creating session with payload: ${Re(M, null, 2)}`), T("[teleport] phase: POST-sent");
      let N = await go.post(R, M, { headers: P, signal: n, validateStatus: (V) => V < 500 });
      if (T(`[teleport] phase: POST-response status=${N.status}`), !(N.status === 200 || N.status === 201)) {
        let V = `API request failed with status ${N.status}: ${N.statusText}

Response data: ${Re(N.data, null, 2)}`, G = N.data, q = G?.error?.type, X = G?.error?.reason, z = G?.error?.message, K = g ? _se(g.url) : null, J = K ? `${K.owner}/${K.name}` : y ? "a seed bundle (no git source)" : g?.url ?? "no source", Z = K !== null && K.host.toLowerCase() === "github.com" && K.owner.toLowerCase() === "anthropics" && K.name.toLowerCase() === "anthropic", te = typeof z === "string" && z.includes("source repository configuration is not permitted for this environment") || typeof X === "string" && ["monorepo_source_disallowed", "monorepo_byoc_source_missing", "monorepo_source_env_mismatch"].includes(X) || N.status === 400 && !X && q === "invalid_request_error" && !x && g !== null && !y && Z && typeof z === "string" && /^the request was invalid\.?$/i.test(z);
        if ([401, 403, 429].includes(N.status) || X === "github_repo_access_denied" || te) T(V, { level: "error" });
        else {
          let se = (re) => re && /^[a-z][a-z0-9_]*$/.test(re) ? re : void 0;
          xe(Error(`[type=${se(q)},reason=${se(X)},isByocEnv=${x},sentMonorepo=${Z}] ${V}`));
        }
        let ne = z || `${N.status} ${N.statusText || ""}`.trim();
        if (te) ne = Z ? `The source anthropics/anthropic requires a monorepo environment, but "${f?.name ?? m}" was selected. Configure a monorepo environment, or run from a different repository.` : `The selected environment "${f?.name ?? m}" only accepts the Anthropic monorepo (anthropics/anthropic), but the source was ${J}. Run this from a monorepo checkout, or select a different environment.`;
        return e9.onCreateFail?.(ne, "create_request_failed", { status: N.status, serverType: Ago(q), serverReason: Tgo(X) }), null;
      }
      let B = N.data;
      if (!B || typeof B.id !== "string") return xe(Error(`Cannot determine session ID from API response: ${Re(N.data)}`)), e9.onCreateFail?.("Server returned a malformed session response (no session id)", "malformed_response"), null;
      return T(`Successfully created remote session: ${B.id}`), qWa(B.id, e9.source, { project: g !== null && v !== "github_preflight_failed", global: y === null }), { id: B.id, title: B.title || M.title };
    } catch (o5) {
      let s = fo(o5);
      if (uh(o5) || go.isCancel(o5)) return T(`Remote session create aborted: ${s.message}`), null;
      let i = t_(o5);
      if (i) T(`Remote session create failed (network): ${s.message}`, { level: "error" });
      else xe(s);
      return e9.onCreateFail?.(`Cloud session create failed: ${s.message}`, i ? "network_error" : "exception"), null;
    }
  }
  async function C5(e9, t3 = 1e4) {
    if (!jl()) return T(`[archiveRemoteSession] ${e9} skipped: non-first-party provider`), false;
    let n = dGn();
    if (!n) return false;
    let r10 = `${ks().BASE_API_URL}/v1/code/sessions/${e9}/archive`;
    try {
      let o5 = await go.post(r10, {}, { headers: rE(n), timeout: t3, validateStatus: (s) => s < 500 });
      if (o5.status === 200 || o5.status === 409) return T(`[archiveRemoteSession] archived ${e9}`), true;
      return T(`[archiveRemoteSession] ${e9} failed ${o5.status}: ${Re(o5.data)}`), false;
    } catch (o5) {
      return T(`[archiveRemoteSession] ${e9} failed: ${He(o5)}`, { level: "error" }), false;
    }
  }
  async function cBp(e9, t3 = 1e4) {
    if (!jl()) return T(`[interruptRemoteSession] ${e9} skipped: non-first-party provider`), false;
    let n = dGn();
    if (!n) return false;
    try {
      let r10 = rD(e9);
      if (!/^session_[A-Za-z0-9_-]+$/.test(r10)) return false;
      let o5 = await t2();
      if (!o5) return false;
      let { url: s, body: i } = G1n(ks().BASE_API_URL, r10, [{ type: "control_request", request_id: vpt.randomUUID(), request: { subtype: "interrupt" }, uuid: vpt.randomUUID() }], wpt()), a = await x9(), l = await go.post(s, i, { headers: { ...rE(n), "anthropic-beta": oGr, "x-organization-uuid": o5, ...a && { "X-Trusted-Device-Token": a } }, timeout: t3, validateStatus: (c) => c < 500 });
      if (l.status >= 200 && l.status < 300) return T(`[interruptRemoteSession] interrupted ${e9}`), true;
      return T(`[interruptRemoteSession] ${e9} failed ${l.status}: ${Re(l.data)}`), false;
    } catch (r10) {
      return T(`[interruptRemoteSession] ${e9} failed: ${He(r10)}`, { level: "error" }), false;
    }
  }
  function Igo(e9, t3, n) {
    return R2t("subscribe", e9, t3, n, ks().BASE_API_URL, () => Vs()?.accessToken, x9);
  }
  var vpt, cGn, nBp = `You are coming up with a succinct title and git branch name for a coding session based on the provided description. The title should be clear, concise, and accurately reflect the content of the coding task.
You should keep it short and simple, ideally no more than 6 words. Avoid using jargon or overly technical terms unless absolutely necessary. The title should be easy to understand for anyone reading it.
Use sentence case for the title (capitalize only the first word and proper nouns), not Title Case.

The branch name should be clear, concise, and accurately reflect the content of the coding task.
You should keep it short and simple, ideally no more than 4 words. The branch should always start with "claude/" and should be all lower case, with words separated by dashes.

Return a JSON object with "title" and "branch" fields.

Example 1: {"title": "Fix login button not working on mobile", "branch": "claude/fix-mobile-login-button"}
Example 2: {"title": "Update README with installation instructions", "branch": "claude/update-readme"}
Example 3: {"title": "Improve performance of data processing script", "branch": "claude/improve-data-processing"}

Here is the session description:
<description>{description}</description>
Please generate a title and branch name for this session.`;
