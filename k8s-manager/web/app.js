"use strict";
/* k8s-manager UI. Plain JavaScript, no build step. All text goes in with textContent, never as HTML. */

const TOKEN = document.querySelector('meta[name="k8sm-token"]').content;
// The page builds optional parts as null. replaceChildren would show them as the text "null", so skip them.
const nativeReplace = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function (...kids) {
  return nativeReplace.apply(this, kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
};
const $ = (id) => document.getElementById(id);

// ---------- helpers
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else if (k === "disabled") el.disabled = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
async function api(method, path, body, isForm) {
  const opt = { method, headers: { "X-K8SM-Token": TOKEN } };
  if (body !== undefined) {
    if (isForm) opt.body = body;
    else { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  }
  const r = await fetch(path, opt);
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  if (!r.ok) throw new Error((data && data.detail) || `${r.status} ${r.statusText}`);
  return data;
}
function toast(msg, bad) {
  const t = $("toast");
  t.textContent = msg; t.className = "toast" + (bad ? " bad" : "");
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add("hidden"), bad ? 7000 : 3500);
}
function chip(kind, text) { return h("span", { class: "chip " + kind, text }); }
function dot(kind) { return h("span", { class: "dot " + kind }); }
function bytes(n) {
  if (n === null || n === undefined || n === "") return "";
  n = Number(n); const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + " " + u[i];
}
function statusKind(s) {
  if (["Running", "Succeeded", "Completed", "Bound", "Ready", "ok"].includes(s)) return "ok";
  if (["Pending", "ContainerCreating", "PodInitializing", "Terminating", "running"].includes(s)) return "run";
  if (["cancelled"].includes(s)) return "warn";
  return "bad";
}
function field(label, key, obj, opts = {}) {
  const input = h("input", { type: opts.type || "text", value: obj[key] ?? "", placeholder: opts.ph || "", "data-key": key,
    autocomplete: "off", spellcheck: "false" });
  return h("div", { class: "field" }, h("label", { text: label }), input, opts.hint ? h("div", { class: "hint", text: opts.hint }) : null);
}
function checkField(label, key, obj) {
  return h("label", { class: "check" }, h("input", { type: "checkbox", "data-key": key, checked: obj[key] }), label);
}
function readForm(root) {
  const out = {};
  root.querySelectorAll("[data-key]").forEach((el) => {
    out[el.dataset.key] = el.type === "checkbox" ? el.checked : el.value.trim();
  });
  return out;
}

// ---------- state
const S = {
  profile: localStorage.getItem("k8sm-profile") || "", prof: null, saved: false, secrets: { ssh: false, vms: false },
  state: {}, last: {}, running: null, step: localStorage.getItem("k8sm-step") || "targets",
  ping: null, job: null, jobTimer: null, km: { view: "pods", ns: "", q: "", sel: null, tab: "overview", auto: true },
  pods: [], storage: null, demoPod: null, views: null, files: null, persist: null, refresher: null,
};

const STEPS = [
  { id: "arch", n: "◈", t: "Architecture", g: "Overview" },
  { id: "targets", n: "1", t: "Targets", g: "Cluster" },
  { id: "ping", n: "2", t: "Reach the VMs" },
  { id: "preflight", n: "3", t: "RKE2 preflight" },
  { id: "install", n: "4", t: "Install RKE2" },
  { id: "cluster", n: "5", t: "Cluster status" },
  { id: "drivers", n: "6", t: "Install CSI + COSI", g: "VAST" },
  { id: "kmm", n: "6.1", t: "VAST NFS client" },
  { id: "vast", n: "7", t: "Connect to VAST" },
  { id: "pods", n: "8", t: "Demo pod", g: "Demo" },
  { id: "views", n: "9", t: "Views on VAST" },
  { id: "files", n: "10", t: "Files + persistence" },
  { id: "cleanup", n: "11", t: "Clean up", g: "Finish" },
  { id: "log", n: "≡", t: "Log", g: "Records" },
];
function stepOfAction(a) {
  if (!a) return "";
  if (a === "rke2.login") return "ping";
  if (a === "rke2.preflight") return "preflight";
  if (["rke2.install", "rke2.adopt", "rke2.kubeconfig"].includes(a)) return "install";
  if (a === "rke2.status") return "cluster";
  if (a.startsWith("vast.verify") || a.startsWith("vast.configure")) return "vast";
  if (["rke2.revert", "rke2.reboot", "vast.revert", "kmm.revert"].includes(a) || a.startsWith("cleanup.")) return "cleanup";
  if (a.startsWith("kmm.")) return "kmm";
  if (a.startsWith("vast.")) return "drivers";
  if (a === "demo.create") return "pods";
  return "";
}
const ok = (a) => S.last[a] && S.last[a].status === "ok";
function doneOf(id) {
  const st = S.state;
  switch (id) {
    case "targets": return S.saved;
    case "ping": return !!(S.ping && S.ping.every((n) => n.icmp.ok && n.ssh.ok)) || ok("rke2.login");
    case "preflight": return ok("rke2.preflight") || !!st.api;
    case "install": return !!st.api;
    case "cluster": return !!(st.api && st.nodes && st.nodes.length === 3 && st.nodes.every((n) => n.status === "Ready"));
    case "drivers": return !!(st.csi_installed && st.cosi_installed);
    case "kmm": { const w = workersOf(st); return w.length > 0 && w.every((n) => n.vastnfs); }
    case "vast": return !!(st.csi_configured && st.cosi_configured);
    case "pods": return !!(S.demoPod && S.demoPod.status === "Running");
    case "views": return !!(S.views && S.views.volumes.some((v) => v.views.length));
    case "files": return !!(S.persist && S.persist.verified);
    default: return false;
  }
}
function lockOf(id) {
  const st = S.state;
  if (id === "targets" || id === "arch") return "";
  if (id === "log") return S.saved ? "" : "Save a profile first";
  if (!S.saved) return "Save the targets in step 1 first";
  if (["cluster", "drivers", "kmm", "pods", "views", "files"].includes(id) && !st.api)
    return st.kubeconfig ? "The cluster does not answer. " + (st.error || "") : "Install RKE2 (step 4) or adopt an existing cluster first";
  if (id === "vast" && !(st.csi_installed || st.cosi_installed)) return "Install the drivers (step 6) first";
  if (id === "views" && !(st.csi_configured || st.cosi_configured)) return "Connect to VAST (step 7) first";
  return "";
}

// ---------- navigation
function renderNav() {
  const nav = $("steps"); nav.replaceChildren();
  for (const s of STEPS) {
    if (s.g) nav.append(h("div", { class: "group", text: s.g }));
    const lock = lockOf(s.id), done = doneOf(s.id);
    const busy = jobRunning() && stepOfAction(runningAction()) === s.id;
    nav.append(h("div", { class: `step${S.step === s.id ? " active" : ""}${done ? " done" : ""}${lock ? " locked" : ""}`,
      title: busy ? "Running now" : lock || "", onclick: () => go(s.id) },
      h("span", { class: "num", text: done ? "✓" : s.n }), s.t,
      busy ? h("span", { class: "spinner dark" }) : lock ? h("span", { class: "lock", text: "🔒" }) : null));
  }
}
function go(id) {
  S.step = id; localStorage.setItem("k8sm-step", id);
  if (S.profile) history.replaceState(null, "", `#/${S.profile}/${id}`);
  S.km.sel = null; closeDrawer();
  renderNav(); renderMain();
}
function page(title, lead, shows, ...body) {
  return [h("h1", { text: title }), lead ? h("p", { class: "lead", text: lead }) : null,
    shows ? h("div", { class: "shows" }, h("b", { text: "What this shows: " }), shows) : null, ...body];
}
function lockBox(id) {
  const l = lockOf(id);
  return l ? h("div", { class: "lockbox" }, "🔒 ", l) : null;
}
function renderMain() {
  clearInterval(S.refresher); S.refresher = null;
  const m = $("main"); m.replaceChildren();
  if (!S.prof && !["targets", "arch"].includes(S.step)) { S.step = "targets"; }
  const fn = { targets: vTargets, ping: vPing, preflight: vPreflight, install: vInstall, cluster: vCluster,
    drivers: vDrivers, kmm: vKmm, vast: vVast, pods: vPods, views: vViews, files: vFiles, cleanup: vCleanup, log: vLog, arch: vArch }[S.step];
  m.append(...[].concat(fn()).filter(Boolean));
}

// ---------- secrets
function secretsModal(onDone, want) {
  const ssh = h("input", { type: "password", autocomplete: "off", placeholder: S.secrets.ssh ? "set (leave empty to keep)" : "" });
  const vms = h("input", { type: "password", autocomplete: "off", placeholder: S.secrets.vms ? "set (leave empty to keep)" : "" });
  modal(h("div", {},
    h("h3", { text: "Secrets for profile " + S.profile }),
    h("p", { class: "muted small", text: "Kept in the server's memory only, never written to disk or shown again. They are forgotten when k8s-manager stops." }),
    h("div", { class: "field" }, h("label", { text: `SSH and sudo password for ${S.prof ? S.prof.ssh_user : ""}` }), ssh),
    h("div", { class: "field" }, h("label", { text: "VMS API token (of a Tenant Admin of the tenant)" }), vms),
    h("div", { class: "btns" },
      h("button", { class: "btn danger ghost", text: "Forget both", onclick: async () => {
        S.secrets = await api("DELETE", `/api/secrets/${S.profile}`); closeModal(); renderAll(); } }),
      h("span", { class: "grow" }),
      h("button", { class: "btn ghost", text: "Cancel", onclick: closeModal }),
      h("button", { class: "btn", text: "Save", onclick: async () => {
        try {
          S.secrets = await api("POST", `/api/secrets/${S.profile}`, { ssh: ssh.value, vms: vms.value });
          ssh.value = ""; vms.value = ""; closeModal(); renderAll();
          if (onDone && (!want || S.secrets[want])) onDone();
        } catch (e) { toast(e.message, true); }
      } }))));
  (want === "vms" ? vms : ssh).focus();
}
function needSecret(kind, then) {
  if (S.secrets[kind]) return then();
  secretsModal(then, kind);
}

// Creates an API token for the Tenant Admin. The password goes to the server once and is not kept.
function tokenModal() {
  const p = S.prof;
  const user = h("input", { type: "text", autocomplete: "off", spellcheck: "false", placeholder: "the Tenant Admin's user name" });
  const pass = h("input", { type: "password", autocomplete: "new-password" });
  const d = new Date(), pad = (n) => String(n).padStart(2, "0");
  const tname = h("input", { type: "text", spellcheck: "false", value: `k8s-manager-${S.profile}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`.slice(0, 64) });
  const use = h("input", { type: "checkbox", checked: true });
  const err = h("div", {});
  const create = h("button", { class: "btn", text: "Create token", onclick: async () => {
    err.replaceChildren();
    create.disabled = true; create.replaceChildren(h("span", { class: "spinner" }), " Creating…");
    try {
      const r = await api("POST", `/api/vast/${S.profile}/token`, { user: user.value, password: pass.value, token_name: tname.value, use: use.checked });
      pass.value = "";
      if (r.used) S.secrets = await api("GET", `/api/secrets/${S.profile}`);
      showToken(r);
    } catch (e) {
      err.replaceChildren(h("div", { class: "notice bad", text: e.message }));
      create.disabled = false; create.textContent = "Create token";
    }
  } });
  for (const i of [user, pass, tname]) i.addEventListener("keydown", (e) => { if (e.key === "Enter" && !create.disabled) create.click(); });
  modal(h("div", {},
    h("h3", { text: "Get an API token for the Tenant Admin" }),
    h("p", { class: "muted small", text: `Logs in to VMS ${p.vms} as the Tenant Admin of tenant ${p.tenant}, and creates an API token for that user (POST /api/apitokens). This creates a token on VAST. The password is used for this one call, and is not saved or logged.` }),
    h("div", { class: "field" }, h("label", { text: "Tenant" }), h("input", { type: "text", value: p.tenant, disabled: true })),
    h("div", { class: "field" }, h("label", { text: "Tenant Admin user name" }), user),
    h("div", { class: "field" }, h("label", { text: "Tenant Admin password" }), pass),
    h("div", { class: "field" }, h("label", { text: "Token name" }), tname),
    h("label", { class: "check" }, use, "Use it as this profile's VMS token (in memory only)"),
    err,
    h("div", { class: "btns" }, h("span", { class: "grow" }), h("button", { class: "btn ghost", text: "Cancel", onclick: () => { pass.value = ""; closeModal(); } }), create)));
  user.focus();
}
function showToken(r) {
  const val = h("input", { type: "text", readonly: true, value: r.token, class: "mono token-out", spellcheck: "false" });
  const copy = h("button", { class: "btn small", text: "⧉ Copy", onclick: async () => {
    try { await navigator.clipboard.writeText(r.token); copy.textContent = "✓ Copied"; } catch (e) { val.select(); toast("Press Cmd+C to copy", true); }
  } });
  modal(h("div", {},
    h("h3", { text: "API token created" }),
    h("div", { class: "notice ok", text: `Token ${r.name} for ${r.owner}${r.expiry ? ", expires " + r.expiry : ""}.` + (r.used ? " It is now this profile's VMS token." : "") }),
    h("div", { class: "field" }, h("label", { text: "API token" }), h("div", { class: "row" }, val, copy)),
    h("div", { class: "notice warn", text: "This is the only time VMS shows the token. Copy it now if you need it elsewhere, and keep it out of files and chats. To revoke it: VMS UI, Administrators > API Tokens." }),
    h("div", { class: "btns" }, h("span", { class: "grow" }), h("button", { class: "btn", text: "Done", onclick: () => { val.value = ""; closeModal(); renderAll(); } }))));
  val.select();
}

// ---------- modal
function modal(content) { $("modal").replaceChildren(content); $("modal-bg").classList.remove("hidden"); }
function closeModal() { $("modal-bg").classList.add("hidden"); $("modal").replaceChildren(); }
function confirmTyped(title, lines, word, then, danger = true) {
  const inp = h("input", { type: "text", autocomplete: "off", spellcheck: "false" });
  const go = h("button", { class: "btn" + (danger ? " danger" : ""), text: "Continue", disabled: true,
    onclick: () => { closeModal(); then(); } });
  inp.addEventListener("input", () => { go.disabled = inp.value !== word; });
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter" && inp.value === word) { closeModal(); then(); } });
  modal(h("div", {}, h("h3", { text: title }), ...lines.map((l) => h("p", { text: l })),
    h("div", { class: "field" }, h("label", {}, "Type ", h("b", { class: "mono", text: word }), " to continue"), inp),
    h("div", { class: "btns" }, h("button", { class: "btn ghost", text: "Cancel", onclick: closeModal }), go)));
  inp.focus();
}

// ---------- jobs and console
function classify(line) {
  if (line.startsWith("$ ")) return "cmd";
  if (line.startsWith("== ")) return "sec";
  if (/^\s+ok\s/.test(line)) return "ok";
  if (/^\s+warn\s/.test(line)) return "warn";
  if (/^\s+FAIL\s/.test(line) || line.startsWith("ERROR")) return "bad";
  if (/^\s+(…|note)\s/.test(line)) return "ok";
  if (line.startsWith("--- ")) return "end";
  return "raw";
}
const PRETTY = { ok: "✓ ", warn: "⚠ ", FAIL: "✗ ", "…": "… ", note: "ℹ " };
function renderLine(line, full) {
  const c = classify(line);
  return h("div", { class: `l ${c}${c === "raw" && !full ? " hidden" : ""}`,
    text: line.replace(/^\s+(ok|warn|FAIL|…|note)\s+/, (m, k) => PRETTY[k]) });
}
function fmtDur(sec) { sec = Math.max(0, Math.floor(sec)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`; }
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch (e) {
    const ta = h("textarea", { class: "hidden" }); ta.value = text; document.body.append(ta); ta.classList.remove("hidden");
    ta.select(); document.execCommand("copy"); ta.remove();
  }
  toast("Copied " + text.split("\n").length + " lines");
}
function jobRunning() { return !!(S.job && S.job.status === "running") || !!S.running; }
function runningAction() { return S.job && S.job.status === "running" ? S.job.action : S.running ? S.running.action : null; }
// Status next to each button and the buttons' enabled state, updated in place (forms are not redrawn).
function syncActions() {
  document.querySelectorAll("[data-last]").forEach((el) => fillLast(el, el.dataset.last));
  const busy = jobRunning(), act = runningAction();
  document.querySelectorAll("[data-run]").forEach((b) => {
    b.disabled = busy || !!b.dataset.lock;
    b.classList.toggle("is-running", busy && act === b.dataset.run);
    b.title = b.dataset.lock || (busy ? "Wait for the running task to finish" : "");
  });
  renderNav(); updateJobPill();
}

function showConsole(job) {
  S.job = { ...job, lines: [], lastOut: Date.now() };
  S.last[job.action] = { id: job.id, status: "running" };
  $("console").classList.remove("hidden");
  $("console-cmdline").textContent = "$ " + job.command;
  $("console-body").replaceChildren();
  appendJob(job);
  pollJob();
}
function appendJob(view) {
  const j = S.job; if (!j) return;
  const was = j.status;
  j.lines.push(...view.lines); j.status = view.status; j.next = view.next; j.command = view.command;
  j.action = view.action; j.started = view.started; j.ended = view.ended;
  if (view.lines.length) j.lastOut = Date.now();
  const running = view.status === "running";
  $("console-title").textContent = view.title;
  const st = $("console-status"); st.replaceChildren(chip(statusKind(view.status), view.status));
  $("console-cancel").classList.toggle("hidden", !running);
  $("console-spin").classList.toggle("hidden", !running);
  $("console-progress").classList.toggle("hidden", !running);
  $("console-working").classList.toggle("hidden", !running);
  const body = $("console-body");
  const full = $("console-full").checked;
  const near = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  for (const line of view.lines) {
    if (classify(line) === "cmd") continue;
    body.append(renderLine(line, full));
  }
  if (near) body.scrollTop = body.scrollHeight;
  tick();
  if (was !== view.status) { S.last[view.action] = { id: view.id, status: view.status }; syncActions(); }
  else updateJobPill();
}
// Once a second while a job runs: elapsed time, and how long since the last output.
function tick() {
  const j = S.job; if (!j) return;
  const end = j.status === "running" ? Date.now() / 1000 : (j.ended || Date.now() / 1000);
  $("console-elapsed").textContent = j.started ? fmtDur(end - j.started) : "";
  if (j.status === "running") {
    const quiet = Math.floor((Date.now() - (j.lastOut || Date.now())) / 1000);
    const last = [...j.lines].reverse().find((l) => classify(l) !== "raw" && classify(l) !== "cmd") || "";
    const doing = last.startsWith("== ") ? last.slice(3) : "";
    $("console-working-text").textContent = (doing ? `Working on: ${doing}` : "Working") +
      (quiet >= 5 ? `  ·  no new output for ${quiet} s, still running` : "");
    const pill = $("job-pill");
    if (!pill.classList.contains("hidden")) pill.lastChild.textContent = `${$("console-title").textContent}  ${fmtDur(end - j.started)}`;
  }
}
setInterval(tick, 1000);
async function pollJob() {
  clearTimeout(S.jobTimer);
  const j = S.job; if (!j) return;
  try {
    const v = await api("GET", `/api/jobs/${j.id}?start=${j.next || 0}`);
    appendJob(v);
    if (v.status === "running") { S.jobTimer = setTimeout(pollJob, 700); return; }
    S.running = null;
    S.last[v.action] = { id: v.id, status: v.status }; syncActions();
    toast(`${v.title}: ${v.status}`, v.status !== "ok");
    await refreshState();
    if (S.job && S.job._then) { const f = S.job._then; S.job._then = null; f(v.status); }
  } catch (e) { S.jobTimer = setTimeout(pollJob, 2000); }
}
function updateJobPill() {
  const p = $("job-pill"), j = S.job;
  if (j && j.status === "running") {
    if (p.classList.contains("hidden") || !p.firstChild) p.replaceChildren(h("span", { class: "spinner" }), h("span", { text: $("console-title").textContent }));
    p.classList.remove("hidden");
  } else p.classList.add("hidden");
}
$("console-close").addEventListener("click", () => $("console").classList.add("hidden"));
$("job-pill").addEventListener("click", () => $("console").classList.remove("hidden"));
$("console-cancel").addEventListener("click", () => S.job && api("POST", `/api/jobs/${S.job.id}/cancel`));
$("console-cmd").addEventListener("click", () => $("console-cmdline").classList.toggle("hidden"));
$("console-copy").addEventListener("click", () => S.job && copyText(S.job.lines.join("\n")));
$("console-full").addEventListener("change", () => {
  const full = $("console-full").checked;
  $("console-body").querySelectorAll(".l.raw").forEach((el) => el.classList.toggle("hidden", !full));
});
async function openJob(id) {
  const v = await api("GET", `/api/jobs/${id}?start=0`);
  S.job = { ...v, lines: [], next: 0, lastOut: Date.now() };
  $("console").classList.remove("hidden");
  $("console-cmdline").textContent = "$ " + v.command; $("console-body").replaceChildren();
  appendJob(v);
  if (v.status === "running") pollJob();
}
async function run(action, opts = {}, then) {
  const go = async () => {
    try {
      const job = await api("POST", `/api/run/${S.profile}`, { action, ...opts });
      showConsole(job); S.job._then = then || null;
    } catch (e) { toast(e.message, true); }
  };
  const needsVms = action.startsWith("vast.verify") || action.startsWith("vast.configure");
  needSecret("ssh", () => (needsVms ? needSecret("vms", go) : go()));
}
async function startTask(path, body, then) {
  try { const job = await api("POST", path, body); showConsole(job); S.job._then = then || null; }
  catch (e) { toast(e.message, true); }
}
function lastResult(action) {
  const el = h("span", { class: "row", "data-last": action });
  fillLast(el, action);
  return el;
}
function fillLast(el, action) {
  const l = S.last[action];
  const key = l ? l.id + l.status : "";
  if (el.dataset.key === key && el.firstChild) return;
  el.dataset.key = key;
  if (!l) { el.replaceChildren(h("span", { class: "muted small", text: "not run yet" })); return; }
  const running = l.status === "running";
  el.replaceChildren(running ? h("span", { class: "chip run" }, h("span", { class: "spinner dark" }), "running") : chip(statusKind(l.status), l.status),
    h("button", { class: "btn ghost small", text: running ? "Show output" : "Show result", onclick: () => openJob(l.id) }));
}
function actionRow(label, action, opts = {}) {
  const busy = jobRunning();
  const btn = h("button", { class: "btn" + (opts.ghost ? " ghost" : "") + (opts.danger ? " danger" : "") + (busy && runningAction() === action ? " is-running" : ""),
    text: label, "data-run": action, "data-lock": opts.disabled || "",
    disabled: busy || !!opts.disabled, title: opts.disabled || "",
    onclick: async () => {
      if (opts.before) { try { await opts.before(); } catch (e) { return; } }
      const start = () => run(action, opts.word ? { confirm: opts.word, ...(opts.extra ? opts.extra() : {}) } : (opts.extra ? opts.extra() : {}), opts.then);
      if (opts.word) confirmTyped(label, opts.lines || [], opts.word, start, !!opts.danger);
      else start();
    } });
  return h("div", { class: "row" }, btn, lastResult(action));
}

// ---------- refresh
async function refreshState() {
  if (!S.profile || !S.saved) return;
  try {
    const [st, last, sec] = await Promise.all([api("GET", `/api/state/${S.profile}`), api("GET", `/api/last/${S.profile}`),
      api("GET", `/api/secrets/${S.profile}`)]);
    const sig = (x, l, c) => JSON.stringify([{ ...x, nodes: (x.nodes || []).map((n) => n.name + n.status + n.vastnfs) }, l, c]);
    const changed = sig(st, last.last, sec) !== sig(S.state, S.last, S.secrets);
    S.state = st; S.last = last.last; S.running = last.running; S.secrets = sec;
    if (!S.job && last.running) { openJob(last.running.id); }
    updateTop();
    syncActions();
    if (changed && !["targets", "vast", "pods", "files", "log", "arch"].includes(S.step)) renderMain();
  } catch (e) { /* the next poll retries */ }
}
function updateTop() {
  const b = $("secrets-btn");
  b.textContent = `🔒 SSH ${S.secrets.ssh ? "✓" : "–"}  ·  VMS token ${S.secrets.vms ? "✓" : "–"}`;
  b.classList.toggle("on", S.secrets.ssh && S.secrets.vms);
}
function renderAll() { updateTop(); renderNav(); renderMain(); }

// ---------- 1 targets
function vTargets() {
  const p = S.prof || { ...S.defaults };
  const form = h("div", { class: "form" },
    field("Profile name", "name", p, { hint: "One profile per demo environment" }),
    field("SSH user", "ssh_user", p, { ph: "vastdata" }),
    field("SSH port", "ssh_port", p, { type: "number" }),
    field("Control plane IP", "control_plane", p, { ph: "10.0.0.11" }),
    field("Worker 1 IP", "worker_1", p, { ph: "10.0.0.12" }),
    field("Worker 2 IP", "worker_2", p, { ph: "10.0.0.13" }),
    field("Demo namespace", "demo_namespace", p, { hint: "Where step 8 creates the demo pod" }));
  const opts = h("div", { class: "row" }, checkField("Stop Docker and containerd on install (--disable-docker)", "disable_docker", p),
    checkField("Stop firewalld on install (--disable-firewalld)", "disable_firewalld", p));
  const save = async (asNew) => {
    const data = { ...(S.prof || S.defaults), ...readForm(card) };
    try {
      const saved = await api("POST", "/api/profiles", data);
      S.prof = saved; S.profile = saved.name; S.saved = true; localStorage.setItem("k8sm-profile", saved.name);
      await loadProfiles(); toast("Saved profile " + saved.name); await refreshState(); renderAll();
    } catch (e) { toast(e.message, true); }
  };
  const card = h("div", { class: "card" }, form, h("h2", { text: "Options" }), opts,
    h("div", { class: "row" }, h("p", {}),
      h("button", { class: "btn", text: "Save profile", onclick: () => save() }),
      h("button", { class: "btn ghost", text: "New profile", onclick: () => {
        S.prof = null; S.saved = false; S.profile = ""; renderAll(); } })));
  const scriptCard = S.saved ? h("div", { class: "card" },
    h("h2", { text: "Start-to-end script" }),
    h("p", { class: "muted", text: "A bash script with this profile's settings that runs the same steps as this app: 'up' runs steps 2 to 10, 'down' runs the clean-up of step 11, or give step numbers. It uses the same scripts and profile folder, so this app sees what it did. It asks for the SSH password and VMS token; none are in the file." }),
    h("div", { class: "row" }, h("button", { class: "btn", text: "⬇ Download k8sm-" + S.profile + ".sh", onclick: downloadScript }),
      h("span", { class: "mono small muted", text: `chmod +x k8sm-${S.profile}.sh && ./k8sm-${S.profile}.sh up` }))) : null;
  return page("1. Targets", "The three VMs to build the cluster on. Saved as a profile, without any password.",
    "the demo runs against a named environment that anyone can recreate with the same values.",
    card, scriptCard, S.prof && S.prof._cluster_saved && S.prof._cluster_saved.length ?
      h("div", { class: "notice info", text: "This profile has a cluster on " + S.prof._cluster_saved.join(", ") + ". The IPs cannot be changed until it is cleaned up (step 11)." }) : null);
}

async function downloadScript() {
  try {
    const r = await fetch(`/api/profiles/${S.profile}/script`, { headers: { "X-K8SM-Token": TOKEN } });
    if (!r.ok) throw new Error((await r.json()).detail || r.statusText);
    const a = h("a", { href: URL.createObjectURL(await r.blob()), download: `k8sm-${S.profile}.sh` });
    document.body.append(a); a.click(); a.remove();
    toast(`Downloaded k8sm-${S.profile}.sh`);
  } catch (e) { toast(e.message, true); }
}

// ---------- 2 ping
function vPing() {
  const cards = h("div", { class: "grid3" });
  const draw = () => {
    cards.replaceChildren();
    const nodes = S.ping || [["control-plane", S.prof.control_plane], ["worker-1", S.prof.worker_1], ["worker-2", S.prof.worker_2]].map(([role, ip]) => ({ role, ip }));
    for (const n of nodes) {
      const line = (label, r) => h("div", { class: "row" }, r ? dot(r.ok ? "ok" : "bad") : dot("off"), h("span", { text: label }),
        h("span", { class: "muted small", text: r ? r.detail : "" }));
      cards.append(h("div", { class: "node-card" }, h("h3", { text: n.role }), h("div", { class: "ip", text: n.ip }),
        line("Ping (ICMP)", n.icmp), line(`SSH port ${S.prof.ssh_port}`, n.ssh), n.role === "control-plane" ? line("Kubernetes API 6443", n.api) : null));
    }
  };
  draw();
  const pingBtn = h("button", { class: "btn", text: "Ping all three", onclick: async () => {
    pingBtn.disabled = true; pingBtn.textContent = "Pinging…";
    try { S.ping = (await api("POST", `/api/ping/${S.profile}`)).nodes; draw(); renderNav(); }
    catch (e) { toast(e.message, true); }
    pingBtn.disabled = false; pingBtn.textContent = "Ping all three";
  } });
  return page("2. Reach the VMs", "Checks from this computer that each VM answers, and that SSH works with your password and sudo.",
    "the VMs are reachable before anything is installed. Port 6443 opens only once Kubernetes runs.",
    h("div", { class: "row" }, pingBtn), h("p"), cards,
    h("h2", { text: "SSH login and sudo" }),
    h("div", { class: "card" }, h("p", { class: "muted", text: "Logs in to every VM and runs sudo. Changes nothing." }),
      actionRow("Check login and sudo", "rke2.login")));
}

// ---------- 3 preflight
function vPreflight() {
  return page("3. RKE2 preflight", "Read-only checks on every VM: OS, CPU, memory, disk, ports, time sync, SELinux, firewall, Docker, and the network ranges.",
    "nothing is installed until every node passes, so a failed demo never leaves a half-built cluster.",
    h("div", { class: "card" },
      h("p", {}, "Options from the profile: ",
        chip(S.prof.disable_docker ? "warn" : "off", S.prof.disable_docker ? "will stop Docker" : "Docker untouched"), " ",
        chip(S.prof.disable_firewalld ? "warn" : "off", S.prof.disable_firewalld ? "will stop firewalld" : "firewalld untouched"),
        h("span", { class: "muted small", text: "  (change them in step 1)" })),
      actionRow("Run preflight", "rke2.preflight")));
}

// ---------- 4 install
function vInstall() {
  const st = S.state;
  return page("4. Install RKE2", "Installs RKE2 on the three VMs: one control plane and two workers. Takes 5 to 10 minutes. Saves a baseline of each VM first, so step 11 can remove everything.",
    "a production-grade Kubernetes cluster from three plain VMs, with one command.",
    h("div", { class: "card" }, h("p", {}, "Cluster: ",
      st.api ? chip("ok", "running and answering") : st.kubeconfig ? chip("bad", "kubeconfig saved, but no answer") : chip("off", "not installed in this profile")),
      actionRow("Install RKE2", "rke2.install", { word: "install", disabled: st.api ? "Already installed" : "",
        lines: [`RKE2 will be installed on ${S.prof.control_plane}, ${S.prof.worker_1} and ${S.prof.worker_2}.`,
          S.prof.disable_docker ? "Docker and containerd will be stopped on all three." : "Docker is not touched."] })),
    h("h2", { text: "Already installed?" }),
    h("div", { class: "card" },
      h("p", { class: "muted", text: "If the cluster was installed with rke2/rke2.sh from the project folder, adopt it: this checks it and saves its kubeconfig in this profile. Revert still works from here." }),
      actionRow("Adopt the existing cluster", "rke2.adopt", { ghost: true, disabled: st.kubeconfig ? "This profile already has a cluster" : "" }),
      h("p"), actionRow("Fetch the kubeconfig again", "rke2.kubeconfig", { ghost: true, disabled: st.kubeconfig ? "" : "No cluster in this profile" })));
}

// ---------- 5 cluster
function vCluster() {
  const st = S.state;
  const nodes = h("table", { class: "k" }, h("thead", {}, h("tr", {}, ...["Node", "Status", "Roles", "IP", "Version", "OS", "Age"].map((t) => h("th", { text: t })))),
    h("tbody", {}, ...(st.nodes || []).map((n) => h("tr", {}, h("td", {}, h("span", { class: "name-cell" }, dot(statusKind(n.status)), n.name)),
      h("td", {}, chip(statusKind(n.status), n.status)), h("td", { text: n.roles }), h("td", { class: "mono", text: n.ip }),
      h("td", { text: n.version }), h("td", { class: "small", text: n.os }), h("td", { text: n.age })))));
  const nsBox = h("div", { class: "grid3" }, h("div", { class: "muted", text: "Loading pods…" }));
  api("GET", `/api/k8s/${S.profile}/pods`).then((r) => {
    const by = {};
    for (const p of r.pods) { const b = (by[p.namespace] ||= { total: 0, running: 0, bad: 0 }); b.total++; if (p.status === "Running" || p.status === "Completed") b.running++; else if (statusKind(p.status) === "bad") b.bad++; }
    nsBox.replaceChildren(...Object.entries(by).map(([ns, b]) => h("div", { class: "stat" },
      h("div", { class: "row" }, h("b", { text: ns }), h("span", { class: "grow" }), b.bad ? chip("bad", b.bad + " failing") : chip("ok", "healthy")),
      h("div", { class: "l", text: `${b.running} of ${b.total} pods running` }))));
  }).catch((e) => nsBox.replaceChildren(h("div", { class: "notice bad", text: e.message })));
  return page("5. Cluster status", "The nodes and the pods running in each namespace.",
    "three nodes are Ready and the system pods are healthy.", lockBox("cluster"),
    h("div", { class: "card" }, nodes), h("h2", { text: "Pods by namespace" }), nsBox,
    h("p"), h("div", { class: "row" }, h("button", { class: "btn", text: "Open the pod manager →", onclick: () => go("pods") }),
      actionRow("Detailed RKE2 status", "rke2.status", { ghost: true })));
}

// ---------- 6 drivers
function vDrivers() {
  const st = S.state;
  return page("6. Install the CSI and COSI drivers", "Installs Helm and the VAST CSI driver (NFS volumes) and COSI driver (S3 buckets), version 2.7.4. This does not contact VAST.",
    "Kubernetes learns to ask VAST for storage: volumes through CSI, buckets through COSI.", lockBox("drivers"),
    h("div", { class: "card" },
      h("p", {}, "CSI driver: ", st.csi_installed ? chip("ok", "installed") : chip("off", "not installed"),
        "   COSI driver: ", st.cosi_installed ? chip("ok", "installed") : chip("off", "not installed")),
      actionRow("Driver preflight", "vast.preflight", { ghost: true }), h("p"),
      actionRow("Install the drivers", "vast.install", { word: "install", disabled: st.csi_installed && st.cosi_installed ? "Already installed" : "",
        lines: ["Helm and the VAST CSI and COSI drivers will be installed on the cluster. VAST is not contacted."] }), h("p"),
      actionRow("Driver status", "vast.status", { ghost: true })));
}

// ---------- 6.1 VAST NFS client (KMM)
const workersOf = (st) => (st.nodes || []).filter((n) => !/control-plane|master/.test(n.roles));
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  for (const kid of kids) if (kid) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
// Like the VAST picture: the in-tree client uses one connection to one VIP, the VAST client spreads over all VIPs.
function nfsDiagram(multi, live) {
  const vips = 4, W = 420, H = 190, ys = [...Array(vips).keys()].map((i) => 34 + i * 38);
  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "nfsdiag", role: "img",
    "aria-label": multi ? "VAST NFS client: connections from each worker to every VIP" : "In-tree NFS client: one connection to one VIP" });
  g.append(svg("text", { x: 10, y: 16, class: "ttl" }, "VAST cluster (VIP pool)"), svg("text", { x: W - 10, y: 16, class: "ttl", "text-anchor": "end" }, "Kubernetes workers"));
  const wy = [52, 128];
  for (const a of wy) for (const [i, y] of ys.entries()) {
    if (!multi && (wy.indexOf(a) !== i)) continue;
    g.append(svg("line", { x1: 120, y1: y + 12, x2: W - 130, y2: a + 18, class: "ln" + (multi ? " mp" + (live ? " live" : "") : "") }));
  }
  ys.forEach((y, i) => { g.append(svg("rect", { x: 10, y, width: 110, height: 26, rx: 4, class: "vip" }), svg("text", { x: 65, y: y + 17, class: "lbl", "text-anchor": "middle" }, `VIP ${i + 1}`)); });
  wy.forEach((y, i) => { g.append(svg("rect", { x: W - 130, y, width: 120, height: 36, rx: 4, class: "box" }), svg("text", { x: W - 70, y: y + 22, class: "lbl", "text-anchor": "middle" }, `worker-${i + 1}`)); });
  return g;
}
function vKmm() {
  const st = S.state, workers = workersOf(st);
  const loaded = workers.filter((n) => n.vastnfs).length, all = workers.length > 0 && loaded === workers.length;
  const opts = st.nfs_mount_options, multi = (opts || []).some((o) => o.startsWith("remoteports="));
  const running = jobRunning() && runningAction() === "kmm.install";
  const steps = ["Node kernel version", "KMM Module", "Kernel map match", "Build module image", "Push to registry", "Worker pod", "modprobe VAST NFS", "VAST NFS available"];
  const flow = h("div", { class: "flow" }, ...steps.flatMap((t, i) => [i ? h("span", { class: "flow-arrow", text: "→" }) : null,
    h("div", { class: "flow-step" + (all ? " done" : running ? " run" : "") }, h("span", { class: "flow-n", text: all ? "✓" : String(i + 1) }), t)]));
  const nodeRows = workers.length ? workers.map((n) => h("div", { class: "row" }, h("b", { text: n.name }),
    h("span", { class: "mono small muted", text: n.kernel || "" }),
    n.vastnfs ? chip("ok", "VAST NFS loaded") : chip("off", "in-tree NFS client"))) : [h("span", { class: "muted", text: "No workers found." })];
  const optView = opts === null || opts === undefined ? chip("off", "no storage class vast-nfs yet (step 7)")
    : multi ? h("div", { class: "optlist" }, chip("ok", "multipath"), ...opts.map((o) => h("span", { class: "mono small", text: o })))
    : chip(all ? "warn" : "off", all ? "plain NFS: configure CSI again in step 7" : "plain NFS mount options");
  const lock = st.demo_exists ? "Delete the demo pod first (11.2): its VAST volume is mounted on a worker, which blocks swapping the NFS modules" : "";
  const kmmIn = !!st.kmm_installed || loaded > 0;
  const revLock = !kmmIn ? "Nothing to remove: the VAST NFS client is not installed" : st.demo_exists ? "Delete the demo pod first (11.2): its VAST volume is mounted on a worker" : "";
  // The explanation and status cards fold to their titles; the choice is remembered.
  const folded = localStorage.getItem("k8sm-kmm-folded") === "1";
  const info = h("div", { class: "foldable" + (folded ? " folded" : "") });
  const foldBtn = h("button", { class: "btn ghost small", text: folded ? "▸ Expand all cards" : "▾ Collapse all cards", onclick: () => {
    const f = info.classList.toggle("folded");
    localStorage.setItem("k8sm-kmm-folded", f ? "1" : "0");
    foldBtn.textContent = f ? "▸ Expand all cards" : "▾ Collapse all cards";
  } });
  return page("6.1 VAST NFS client (optional)",
    "Replaces the Linux NFS client on the workers with VAST's multipath NFS client, using Kernel Module Management (KMM): KMM builds the driver for the workers' exact kernel inside the cluster and loads it on every worker. Based on VAST's KMM package for OpenShift, adapted for RKE2.",
    "one volume uses many connections to all VIPs of the pool, instead of one connection to one VIP: more throughput, and no single VIP in the data path.",
    lockBox("kmm"),
    h("div", { class: "row fold-bar" }, foldBtn),
    (info.append(h("div", { class: "grid2" },
      h("div", { class: "card" }, h("h2", {}, "In-tree NFS client  ", chip(multi ? "off" : "info", "one connection")), nfsDiagram(false, false)),
      h("div", { class: "card" }, h("h2", {}, "VAST NFS client  ", chip(multi ? "ok" : "info", "nconnect + remoteports")), nfsDiagram(true, multi))),
    h("div", { class: "card" }, h("h2", { text: "How KMM loads it" }), flow,
      h("p", { class: "muted small", text: "cert-manager and the KMM operator are installed first. The image goes to a small registry on the control plane (node port 30500), which the workers pull from over HTTP." })),
    h("div", { class: "card" }, h("h2", {}, "Status  ", all ? chip("ok", `loaded on ${loaded} of ${workers.length} workers`) : chip("off", `${loaded} of ${workers.length} workers`)),
      h("div", { class: "kv" }, ...nodeRows.flatMap((r) => [r, h("span")]).slice(0, -1)),
      h("p", {}, h("b", { text: "Storage class vast-nfs: " }), optView))), info),
    h("div", { class: "card" },
      lock && !all ? h("div", { class: "lockbox", text: "🔒 " + lock }) : null,
      actionRow("Preflight", "kmm.preflight", { ghost: true }), h("p"),
      actionRow("Install the VAST NFS client", "kmm.install", { word: "install", disabled: lock || (all ? "Already loaded on all workers. Install again only after a worker rebooted" : ""),
        lines: [`On ${S.prof.worker_1} and ${S.prof.worker_2}: the in-tree NFS modules are replaced by the VAST NFS client, and rke2-agent restarts once.`,
          "Adds cert-manager, the KMM operator and a registry to the cluster. The first build takes 10 to 30 minutes."] }), h("p"),
      actionRow("Verify", "kmm.verify", { ghost: true }), h("p"),
      actionRow("Status", "kmm.status", { ghost: true }), h("p"),
      actionRow("Revert: remove the VAST NFS client", "kmm.revert", { word: "revert", danger: true, disabled: revLock,
        lines: [`Unloads the VAST NFS client from ${S.prof.worker_1} and ${S.prof.worker_2}; they use the in-tree NFS client again at the next mount.`,
          "Removes the registry, the KMM operator, cert-manager and the registry mirror that install added. The same as step 11.4."] })),
    all && !multi && st.csi_installed ? h("div", { class: "notice warn" }, "The driver is loaded. Now run Configure CSI again in step 7, so new volumes mount with the multipath options. ",
      h("button", { class: "btn small", text: "Go to step 7 →", onclick: () => go("vast") })) : null,
    h("div", { class: "notice info", text: "Volumes keep the mount options they were created with: create the demo pod (step 8) after configuring CSI. In the pod's Shell tab, `grep nfs /proc/mounts` shows nconnect and remoteports. To remove it: Revert above, or step 11.4. Afterwards, configure CSI again to drop the multipath options." }));
}

// ---------- 7 vast
function vVast() {
  const p = S.prof, st = S.state;
  const form = h("div", { class: "form" },
    field("VMS host", "vms", p, { ph: "vms.example.com", hint: "Host name or IP, without https://" }),
    field("Tenant", "tenant", p),
    field("VIP pool", "vip_pool", p, { hint: "In that tenant, reachable from all nodes" }),
    field("NFS view policy (CSI)", "nfs_policy", p),
    field("S3 view policy (COSI)", "s3_policy", p),
    field("CSI path", "csi_path", p, { ph: "/k8s-demo", hint: "Volumes go under PATH/csi" }),
    field("COSI path", "cosi_path", p, { ph: "/k8s-demo-cosi", hint: "Buckets go under PATH/cosi. Must not be inside an S3 view" }),
    field("CA file (optional)", "ca_file", p, { hint: "Only if VMS has no publicly trusted certificate" }),
    h("div", { class: "field" }, h("label", { text: "S3 scheme" }),
      h("select", { "data-key": "s3_scheme" }, ...["https", "http"].map((s) => h("option", { value: s, text: s, selected: p.s3_scheme === s || null })))));
  const card = h("div", { class: "card" }, form, h("p"), h("div", { class: "row" },
    h("button", { class: "btn ghost", text: "Save settings", onclick: async () => {
      try { S.prof = await api("POST", "/api/profiles", { ...S.prof, ...readForm(card) }); toast("Saved"); renderNav(); }
      catch (e) { toast(e.message, true); }
    } }),
    h("span", {}, "VMS token: ", S.secrets.vms ? chip("ok", "entered") : chip("warn", "not entered"), " ",
      h("button", { class: "btn ghost small", text: S.secrets.vms ? "Change" : "Enter token", onclick: () => secretsModal(null, "vms") }), " ",
      h("button", { class: "btn small", text: "🔑 Get API token", title: "Create an API token for the Tenant Admin, with its user name and password",
        onclick: async () => { try { S.prof = await api("POST", "/api/profiles", { ...S.prof, ...readForm(card) }); tokenModal(); } catch (e) { toast(e.message, true); } } }))));
  const saveFirst = async () => {
    try { S.prof = await api("POST", "/api/profiles", { ...S.prof, ...readForm(card) }); } catch (e) { toast(e.message, true); throw e; }
  };
  const btn = (label, action, word, ghost) => actionRow(label, action, { word, ghost, before: saveFirst, lines: word ? [
    `Stores the token in the cluster and creates the ${action.endsWith("csi") ? "storage and snapshot" : "bucket"} classes for tenant ${p.tenant}.`,
    "The classes cannot be changed later without reinstalling that driver."] : [] });
  return page("7. Connect to VAST", "Checks the VAST settings and that every VIP is reachable from every node, then connects each driver to the tenant.",
    "the drivers act as a Tenant Admin of one tenant only, and data stays under the chosen paths.", lockBox("vast"),
    card,
    h("div", { class: "grid2" },
      h("div", { class: "card" }, h("h2", {}, "CSI (NFS volumes)  ", st.csi_configured ? chip("ok", "configured") : chip("off", "not configured")),
        (btn("Verify for CSI", "vast.verify.csi", null, true)), h("p"), (btn("Configure CSI", "vast.configure.csi", "configure"))),
      h("div", { class: "card" }, h("h2", {}, "COSI (S3 buckets)  ", st.cosi_configured ? chip("ok", "configured") : chip("off", "not configured")),
        (btn("Verify for COSI", "vast.verify.cosi", null, true)), h("p"), (btn("Configure COSI", "vast.configure.cosi", "configure")))),
    h("div", { class: "notice info", text: "Use a token of a Tenant Admin. Verify fails for COSI if the token can see other tenants, or if the COSI path is inside an S3 view." }),
    h("div", { class: "notice info", text: workersOf(st).length && workersOf(st).every((n) => n.vastnfs)
      ? "The VAST NFS client runs on both workers: Configure CSI adds the multipath mount options (nconnect=8, remoteports over all VIPs of the pool). Run it again if CSI was configured before step 6.1."
      : "Configure CSI uses plain NFS mount options. For multipath, install the VAST NFS client in step 6.1 first (optional), then configure CSI." }));
}

// ---------- 8 pod manager
const KM_VIEWS = [["Workloads", [["pods", "Pods"], ["images", "Images"]]], ["Storage", [["pvcs", "Volume claims"], ["pvs", "Persistent volumes"], ["buckets", "Buckets"], ["classes", "Storage classes"]]], ["Cluster", [["nodes", "Nodes"]]]];
function vPods() {
  const lock = lockBox("pods");
  if (lock) return page("8. Demo pod", "", "", lock);
  const nav = h("div", { class: "km-nav" });
  const crumb = h("span", { class: "crumb" });
  const nsSel = h("select", { onchange: () => { S.km.ns = nsSel.value; kmLoad(); } }, h("option", { value: "", text: "All namespaces" }));
  const search = h("input", { type: "search", placeholder: "Filter by name", value: S.km.q, oninput: () => { S.km.q = search.value; kmDraw(); } });
  const auto = h("label", { class: "check small" }, h("input", { type: "checkbox", checked: S.km.auto, onchange: (e) => { S.km.auto = e.target.checked; } }), "Auto-refresh");
  const create = h("button", { class: "btn", text: "+ Create CSI + COSI pod", onclick: createDemo });
  const cards = h("div", { class: "km-cards" });
  const table = h("div", { class: "km-table" }, h("div", { class: "empty", text: "Loading…" }));
  const km = h("div", { class: "km" }, nav, h("div", { class: "km-main" },
    h("div", { class: "km-toolbar" }, crumb, h("span", { class: "grow" }), nsSel, search, auto,
      h("button", { class: "btn ghost", text: "⟳ Refresh", onclick: () => kmLoad() }), create), cards, table));
  S.kmEls = { nav, crumb, nsSel, cards, table, create };
  kmLoad(true);
  S.refresher = setInterval(() => { if (S.km.auto && !document.hidden) kmLoad(); }, 3000);
  return page("8. Demo pod", "A Kubernetes manager for this cluster. Create the demo pod: it gets an NFS volume from VAST CSI at /data and S3 bucket credentials from VAST COSI at /cosi.",
    "one pod using both VAST file and object storage, requested the same way as any Kubernetes resource.", km);
}
async function kmLoad(first) {
  const E = S.kmEls; if (!E || S.step !== "pods") return;
  try {
    const [pods, storage, nss] = await Promise.all([api("GET", `/api/k8s/${S.profile}/pods?ns=${encodeURIComponent(S.km.ns)}`),
      api("GET", `/api/k8s/${S.profile}/storage`), first ? api("GET", `/api/k8s/${S.profile}/namespaces`) : null]);
    const before = new Set(S.pods.map((p) => p.namespace + "/" + p.name));
    S.pods = pods.pods; S.storage = storage; S.newPods = first ? new Set() : new Set(S.pods.filter((p) => !before.has(p.namespace + "/" + p.name)).map((p) => p.namespace + "/" + p.name));
    const demo = S.pods.filter((p) => p.namespace === S.prof.demo_namespace && p.owner === "vast-demo");
    S.demoPod = demo.find((p) => p.status === "Running") || demo[0] || null;
    if (nss) { E.nsSel.replaceChildren(h("option", { value: "", text: "All namespaces" }), ...nss.namespaces.map((n) => h("option", { value: n, text: n, selected: S.km.ns === n || null }))); }
    kmDraw(); renderNav();
    if (S.km.sel && S.km.tab === "overview") drawerRefresh();
  } catch (e) { E.table.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
}
function kmDraw() {
  const E = S.kmEls, st = S.storage || { pvcs: [], pvs: [], buckets: [], bucket_claims: [], storage_classes: [] };
  const imgs = imageRows(S.pods);
  const counts = { pods: S.pods.length, images: imgs.length, pvcs: st.pvcs.length, pvs: st.pvs.length, buckets: st.bucket_claims.length, classes: st.storage_classes.length + (st.bucket_classes || []).length, nodes: (S.state.nodes || []).length };
  E.nav.replaceChildren(...KM_VIEWS.flatMap(([g, items]) => [h("div", { class: "h", text: g }),
    ...items.map(([id, t]) => h("a", { class: S.km.view === id ? "active" : "", onclick: () => { S.km.view = id; kmDraw(); } }, t, h("span", { class: "count", text: counts[id] })))]));
  const label = KM_VIEWS.flatMap(([g, i]) => i.map(([id, t]) => [id, g + " › " + t])).find(([id]) => id === S.km.view)[1];
  E.crumb.textContent = label;
  const demo = S.demoPod;
  const exists = !!demo || !!S.state.demo_exists;
  E.create.disabled = exists || !S.state.csi_configured || jobRunning();
  E.create.textContent = exists ? "✓ Demo pod created" : "+ Create CSI + COSI pod";
  E.create.title = exists ? "One demo pod per profile. Clean it up in step 11 to create it again" : !S.state.csi_configured ? "Configure CSI in step 7 first" : "";
  const running = S.pods.filter((p) => p.status === "Running").length;
  const vastPvcs = st.pvcs.filter((x) => (st.storage_classes.find((c) => c.name === x.class) || {}).provisioner === "csi.vastdata.com");
  const nodes = S.state.nodes || [];
  E.cards.replaceChildren(
    stat(`${running}/${S.pods.length}`, "Pods running" + (S.km.ns ? " in " + S.km.ns : "")),
    stat(`${vastPvcs.filter((x) => x.status === "Bound").length}/${vastPvcs.length}`, "VAST volumes bound (CSI)"),
    stat(`${st.bucket_claims.filter((b) => b.ready).length}/${st.bucket_claims.length}`, "VAST buckets ready (COSI)"),
    stat(`${nodes.filter((n) => n.status === "Ready").length}/${nodes.length}`, "Nodes ready"));
  const q = S.km.q.toLowerCase(), f = (rows, key = "name") => rows.filter((r) => !q || String(r[key]).toLowerCase().includes(q));
  const nsF = (rows) => rows.filter((r) => !S.km.ns || r.namespace === S.km.ns);
  let t;
  switch (S.km.view) {
    case "pods": t = podsTable(f(S.pods)); break;
    case "images": t = imagesTable(imgs.filter((r) => !q || r.image.toLowerCase().includes(q) || r.pods.some((p) => p.toLowerCase().includes(q)))); break;
    case "pvcs": t = simpleTable(["Name", "Namespace", "Status", "Volume", "Class", "Size", "Age"], f(nsF(st.pvcs)).map((x) => [nameCell(x.name, statusKind(x.status), vastPvcs.includes(x) ? "csi" : ""), x.namespace, chip(statusKind(x.status), x.status), h("span", { class: "mono small", text: x.volume }), x.class, x.size, x.age])); break;
    case "pvs": t = simpleTable(["Name", "Status", "Claim", "Size", "Driver", "VAST path"], f(st.pvs).map((x) => [nameCell(x.name, statusKind(x.status), x.driver === "csi.vastdata.com" ? "csi" : ""), chip(statusKind(x.status), x.status), x.claim, x.size, x.driver, h("span", { class: "mono small", text: x.attrs.root_export ? x.attrs.root_export + "/" + x.name : "" })])); break;
    case "buckets": t = h("div", {}, simpleTable(["Bucket claim", "Namespace", "Class", "Ready", "Bucket on VAST", "Age"], f(nsF(st.bucket_claims)).map((x) => [nameCell(x.name, x.ready ? "ok" : "run", "cosi"), x.namespace, x.class, x.ready ? chip("ok", "ready") : chip("run", "pending"), h("span", { class: "mono small", text: x.bucket }), x.age])),
      simpleTable(["Bucket access", "Namespace", "Claim", "Granted", "Secret with the S3 keys", "Age"], f(nsF(st.bucket_accesses || [])).map((x) => [nameCell(x.name, x.granted ? "ok" : "run", "cosi"), x.namespace, x.claim, x.granted ? chip("ok", "granted") : chip("run", "pending"), h("span", { class: "mono small", text: x.secret }), x.age])),
      st.cosi ? null : h("div", { class: "empty", text: "COSI is not installed" })); break;
    case "classes": t = h("div", {}, simpleTable(["Storage class", "Provisioner", "Reclaim", "VAST settings"], f(st.storage_classes).map((x) => [nameCell(x.name, "ok", x.provisioner === "csi.vastdata.com" ? "csi" : ""), x.provisioner, x.reclaim, h("span", { class: "small mono", text: Object.entries(x.params).filter(([k]) => /vip|policy|root_export|storage_path|view/i.test(k)).map(([k, v]) => `${k}=${v}`).join("  ") })])),
      simpleTable(["Bucket class"], (st.bucket_classes || []).map((n) => [nameCell(n, "ok", "cosi")]))); break;
    case "nodes": t = simpleTable(["Node", "Status", "Roles", "IP", "Version", "Age"], f(nodes).map((n) => [nameCell(n.name, statusKind(n.status)), chip(statusKind(n.status), n.status), n.roles, h("span", { class: "mono", text: n.ip }), n.version, n.age])); break;
  }
  E.table.replaceChildren(t);
}
// One row per image in use: where it comes from, its tag, the digest that was pulled, and who runs it.
function splitImage(ref) {
  let name = ref, digest = "", tag = "";
  if (name.includes("@")) [name, digest] = name.split("@");
  const slash = name.lastIndexOf("/"), colon = name.lastIndexOf(":");
  if (colon > slash) { tag = name.slice(colon + 1); name = name.slice(0, colon); }
  const first = name.split("/")[0];
  const explicit = name.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  const registry = explicit ? first : "docker.io";
  if (explicit) name = name.slice(first.length + 1);
  return { name, tag: tag || (digest ? "" : "latest"), digest, registry };
}
function imageRows(pods) {
  const by = new Map();
  for (const p of pods) for (const c of p.images || []) {
    const r = by.get(c.image) || { image: c.image, ...splitImage(c.image), pods: [], namespaces: new Set(), nodes: new Set(), containers: new Set(), digests: new Set(), init: true, vast: false };
    const pn = `${p.namespace}/${p.name}`; if (!r.pods.includes(pn)) r.pods.push(pn); r.namespaces.add(p.namespace); if (p.node) r.nodes.add(p.node);
    r.containers.add(c.container); if (c.digest) r.digests.add(c.digest); r.init = r.init && c.init;
    r.vast = r.vast || p.csi.length > 0 || p.cosi.length > 0;
    by.set(c.image, r);
  }
  return [...by.values()].sort((a, b) => (b.vast - a.vast) || a.image.localeCompare(b.image));
}
function imagesTable(rows) {
  if (!rows.length) return h("div", { class: "empty", text: "No images" });
  const short = (d) => d ? d.replace(/^sha256:/, "").slice(0, 12) : "";
  const t = simpleTable(["Image", "Tag", "Registry", "Pulled digest", "Pods", "Runs in"], rows.map((r) => [
    h("span", { class: "name-cell" }, dot("ok"), h("span", { class: "mono small", text: r.name }),
      r.init ? h("span", { class: "chip off", text: "init" }) : null, r.vast ? h("span", { class: "badge csi", text: "demo" }) : null),
    h("span", { class: "mono small tagc", text: r.tag || "–" }),
    h("span", { class: "small", text: r.registry }),
    h("span", { class: "mono small", text: [...r.digests].map(short).join(", ") || "–", title: [...r.digests].join("\n") || "Not pulled yet" }),
    h("span", { class: "podc", title: r.pods.join("\n") }, h("b", { text: String(r.pods.length) }), h("span", { class: "muted small", text: "  " + r.pods.map((x) => x.split("/")[1]).join(", ") })),
    h("span", {}, h("span", { class: "small", text: [...r.namespaces].join(", ") }), h("br"),
      h("span", { class: "muted small", text: [...r.nodes].join(", ") }))]));
  t.classList.add("imgs");
  return t;
}
function stat(v, l) { return h("div", { class: "stat" }, h("div", { class: "v", text: v }), h("div", { class: "l", text: l })); }
function nameCell(name, kind, badge) {
  return h("span", { class: "name-cell" }, dot(kind), h("span", { text: name }), badge === "csi" ? h("span", { class: "badge csi", text: "CSI" }) : badge === "cosi" ? h("span", { class: "badge cosi", text: "COSI" }) : null);
}
function simpleTable(cols, rows) {
  if (!rows.length) return h("div", { class: "empty", text: "Nothing here" });
  return h("table", { class: "k" }, h("thead", {}, h("tr", {}, ...cols.map((c) => h("th", { text: c })))),
    h("tbody", {}, ...rows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, c))))));
}
function podsTable(rows) {
  if (!rows.length) return h("div", { class: "empty" }, "No pods. ", S.state.csi_configured ? "Create the demo pod with the button above." : "");
  rows = [...rows].sort((a, b) => (b.csi.length + b.cosi.length > 0) - (a.csi.length + a.cosi.length > 0) || a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name));
  return h("table", { class: "k" },
    h("thead", {}, h("tr", {}, ...["Name", "Namespace", "Ready", "Status", "Restarts", "Node", "Age", ""].map((c) => h("th", { text: c })))),
    h("tbody", {}, ...rows.map((p) => {
      const key = p.namespace + "/" + p.name;
      const isDemo = p.namespace === S.prof.demo_namespace && p.owner === "vast-demo";
      const sel = S.km.sel && S.km.sel.namespace === p.namespace && S.km.sel.name === p.name;
      const act = (icon, title, fn, cls) => h("button", { class: "icon-btn" + (cls ? " " + cls : ""), title, text: icon, disabled: fn ? null : true,
        onclick: (e) => { e.stopPropagation(); fn && fn(); } });
      return h("tr", { class: `click${sel ? " sel" : ""}${S.newPods && S.newPods.has(key) ? " new" : ""}`, onclick: () => openDrawer(p, "overview") },
        h("td", {}, h("span", { class: "name-cell" }, dot(statusKind(p.status)), h("span", { text: p.name }),
          p.csi.length ? h("span", { class: "badge csi", title: "VAST NFS volume: " + p.csi.join(", "), text: "CSI" }) : null,
          p.cosi.length ? h("span", { class: "badge cosi", title: "VAST S3 bucket keys: " + p.cosi.join(", "), text: "COSI" }) : null)),
        h("td", { text: p.namespace }), h("td", { text: p.ready }), h("td", {}, chip(statusKind(p.status), p.status)),
        h("td", { text: p.restarts }), h("td", { text: p.node }), h("td", { text: p.age }),
        h("td", {}, h("div", { class: "actions" },
          act("📄", "Logs", () => openDrawer(p, "logs")),
          act(">_", "Shell", () => openDrawer(p, "shell")),
          act("↻", isDemo ? "Restart (the Deployment creates a new pod)" : "Only the demo pod can be restarted here", isDemo ? () => restartPod(p) : null),
          act("🗑", isDemo ? "Delete" : "Only the demo pod can be deleted here", isDemo ? () => deletePod(p) : null, "bad"))));
    })));
}
function createDemo() {
  const ns = S.prof.demo_namespace;
  confirmTyped("Create the CSI + COSI demo pod", [
    `In namespace ${ns}: a 1 GiB volume claim (class vast-nfs), a bucket claim (class vast-s3) with its access keys, and a Deployment with one pod.`,
    "This creates a view with a quota and an S3 bucket view on VAST, under the paths of step 7."], "create",
  () => startTask(`/api/demo/${S.profile}/create`, undefined, () => kmLoad()), false);
}
function restartPod(p) {
  confirmTyped("Restart pod " + p.name, ["The pod is deleted, and its Deployment starts a new one with a new name. Data on the VAST volume and in the bucket stays."], "restart",
    async () => {
      try { await api("POST", `/api/k8s/${S.profile}/pods/${p.namespace}/${p.name}/delete`, { confirm: p.name }); toast("Deleted " + p.name + ": a new pod is starting"); kmLoad(); }
      catch (e) { toast(e.message, true); }
    }, false);
}
function deletePod(p) {
  confirmTyped("Delete pod " + p.name, [p.owner_kind === "Deployment" ? "Its Deployment will start a new pod." : "This pod has no controller: it will be gone."], p.name,
    async () => {
      try { await api("POST", `/api/k8s/${S.profile}/pods/${p.namespace}/${p.name}/delete`, { confirm: p.name }); toast("Deleted " + p.name); closeDrawer(); kmLoad(); }
      catch (e) { toast(e.message, true); }
    });
}

// ---------- pod drawer
function closeDrawer() { const d = document.querySelector(".drawer"); if (d) d.remove(); S.km.sel = null; }
function openDrawer(p, tab) {
  closeDrawer();
  S.km.sel = { namespace: p.namespace, name: p.name, containers: p.containers }; S.km.tab = tab;
  const body = h("div", { class: "drawer-body" });
  const tabs = h("div", { class: "tabs" });
  const d = h("div", { class: "drawer" },
    h("div", { class: "drawer-head" }, dot(statusKind(p.status)), h("h3", { text: p.name }), h("span", { class: "muted", text: p.namespace }),
      h("span", { class: "grow" }), h("button", { class: "icon-btn", text: "✕", onclick: () => { closeDrawer(); kmDraw(); } })), tabs, body);
  document.body.append(d);
  const draw = () => {
    const list = [["overview", "Overview"], ["events", "Events"], ["logs", "Logs"], ["shell", "Shell"]];
    if (isDemoPod(p)) list.push(["files", "Files"], ["bench", "Benchmark"]);
    if (!list.some(([id]) => id === S.km.tab)) S.km.tab = "overview";
    tabs.replaceChildren(...list.map(([id, t]) =>
      h("button", { class: S.km.tab === id ? "active" : "", text: t, onclick: () => { S.km.tab = id; draw(); } })));
    body.replaceChildren(h("div", { class: "muted", text: "Loading…" }));
    ({ overview: drawOverview, events: drawEvents, logs: drawLogs, shell: drawShell, files: drawPodFiles, bench: drawBench })[S.km.tab](body);
  };
  S.drawerDraw = draw;
  draw(); kmDraw();
}
function drawerRefresh() { if (S.drawerDraw && document.querySelector(".drawer")) drawOverview(document.querySelector(".drawer-body"), true); }
async function drawOverview(body, quiet) {
  const s = S.km.sel; if (!s) return;
  try {
    const d = await api("GET", `/api/k8s/${S.profile}/pods/${s.namespace}/${s.name}`);
    if (S.km.tab !== "overview") return;
    body.replaceChildren(
      h("dl", { class: "kv" }, ...[["Status", chip(statusKind(d.status), d.status)], ["Node", d.node || "–"], ["Pod IP", d.ip || "–"], ["Age", d.age],
        ["Controlled by", d.owner ? `${d.owner_kind} ${d.owner}` : "nothing (standalone pod)"]].flatMap(([k, v]) => [h("dt", { text: k }), h("dd", {}, v)])),
      h("h2", { text: "Containers" }),
      ...d.containers.map((c) => h("div", { class: "card" }, h("div", { class: "row" }, dot(c.ready ? "ok" : "run"), h("b", { text: c.name }), h("span", { class: "mono small muted", text: c.image })),
        h("div", { class: "small", text: c.state + (c.restarts ? `  ·  ${c.restarts} restarts` : "") }),
        c.mounts.length ? simpleTable(["Mounted at", "Volume", ""], c.mounts.map((m) => [h("span", { class: "mono", text: m.path }), m.volume, m.ro ? "read-only" : ""])) : null)),
      h("h2", { text: "Volumes" }),
      simpleTable(["Volume", "Type", "Source", ""], d.volumes.map((v) => {
        const isCsi = v.type === "PersistentVolumeClaim" && S.pods.find((x) => x.name === s.name && x.csi.includes(v.source));
        const isCosi = v.type === "Secret" && S.pods.find((x) => x.name === s.name && x.cosi.includes(v.source));
        return [v.name, v.type, h("span", { class: "mono", text: v.source }), isCsi ? h("span", { class: "badge csi", text: "VAST CSI (NFS)" }) : isCosi ? h("span", { class: "badge cosi", text: "VAST COSI (S3 keys)" }) : ""];
      })));
  } catch (e) { if (!quiet) body.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
}
async function drawEvents(body) {
  const s = S.km.sel;
  try {
    const d = await api("GET", `/api/k8s/${S.profile}/pods/${s.namespace}/${s.name}`);
    body.replaceChildren(d.events.length ? simpleTable(["Type", "Reason", "Message", "Count", "Age"], d.events.map((e) =>
      [chip(e.type === "Normal" ? "ok" : "warn", e.type), e.reason, h("span", { class: "small", text: e.message }), e.count, e.age])) : h("div", { class: "empty", text: "No recent events" }));
  } catch (e) { body.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
}
async function drawLogs(body) {
  const s = S.km.sel;
  const sel = h("select", {}, ...s.containers.map((c) => h("option", { value: c, text: c })));
  const out = h("pre", { class: "out", text: "Loading…" });
  const load = async () => {
    try { out.textContent = (await api("GET", `/api/k8s/${S.profile}/pods/${s.namespace}/${s.name}/logs?container=${encodeURIComponent(sel.value)}`)).logs || "(no output)"; }
    catch (e) { out.textContent = e.message; }
  };
  sel.addEventListener("change", load);
  body.replaceChildren(h("div", { class: "row" }, "Container ", sel, h("button", { class: "btn ghost small", text: "⟳ Reload", onclick: load })), out);
  load();
}
// ---------- the demo pod's uploaded files: list, download, delete (pod drawer and step 10)
const isDemoPod = (p) => !!S.prof && p.namespace === S.prof.demo_namespace && p.owner === "vast-demo";
async function downloadDemoFile(where, name, btn) {
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  try {
    const r = await fetch(`/api/demo/${S.profile}/file?where=${where}&file=${encodeURIComponent(name)}`, { headers: { "X-K8SM-Token": TOKEN } });
    if (!r.ok) { let m = r.statusText; try { m = (await r.json()).detail || m; } catch (e) { /* not JSON */ } throw new Error(m); }
    const url = URL.createObjectURL(await r.blob());
    const a = h("a", { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast(`Downloaded ${name} from ${where === "bucket" ? "the S3 bucket" : "/data"}`);
  } catch (e) { toast(e.message, true); }
  if (btn) { btn.disabled = false; btn.textContent = "⬇"; }
}
function deleteDemoFile(where, name, after) {
  const what = where === "bucket" ? `the object ${name} in the VAST S3 bucket` : `/data/${name} on the VAST volume`;
  const go = h("button", { class: "btn danger", text: "Delete", onclick: async () => {
    go.disabled = true; go.textContent = "Deleting…";
    try { const r = await api("POST", `/api/demo/${S.profile}/file/delete`, { where, file: name }); closeModal(); toast("Deleted " + r.deleted); after && after(); }
    catch (e) { closeModal(); toast(e.message, true); }
  } });
  modal(h("div", {}, h("h3", { text: "Delete " + name }), h("p", { text: `This deletes ${what}, through the demo pod. It cannot be undone.` }),
    h("div", { class: "btns" }, h("button", { class: "btn ghost", text: "Cancel", onclick: closeModal }), go)));
  go.focus();
}
function fileActions(where, name, after) {
  const dl = h("button", { class: "icon-act", text: "⬇", title: "Download " + name, "aria-label": "Download " + name });
  dl.onclick = () => downloadDemoFile(where, name, dl);
  return h("span", { class: "file-acts" }, dl,
    h("button", { class: "icon-act bad", text: "🗑", title: "Delete " + name, "aria-label": "Delete " + name, onclick: () => deleteDemoFile(where, name, after) }));
}
// One row per file: the name, then size and date on a second line, and the two actions on the right.
// Narrow enough for the half-width cards of step 10 and the pod drawer.
function fileList(head, items, where, after) {
  return h("table", { class: "k files" }, h("thead", {}, h("tr", {}, h("th", { text: head }), h("th", {}))),
    h("tbody", {}, ...items.map((x) => h("tr", {},
      h("td", {}, h("div", { class: "mono fname", text: x.name }), h("div", { class: "muted small", text: `${bytes(x.size) || "0 B"}  ·  ${x.when}` })),
      h("td", { class: "acts" }, fileActions(where, x.name, after))))));
}
function demoFileTables(f, after) {
  const vol = f.files.length ? fileList("File on /data", [...f.files].sort((a, b) => b.mtime - a.mtime)
    .map((x) => ({ name: x.name, size: x.size, when: new Date(x.mtime * 1000).toLocaleString() })), "volume", after) : h("div", { class: "empty", text: "No files yet" });
  let bkt = null;
  if (f.bucket) {
    bkt = f.bucket.error ? h("div", { class: "notice bad", text: f.bucket.error }) :
      f.bucket.objects.length ? fileList("Object", f.bucket.objects.map((o) => ({ name: o.name, size: o.size, when: o.modified ? new Date(o.modified).toLocaleString() : "" })), "bucket", after)
        : h("div", { class: "empty", text: "No objects yet" });
  }
  return { vol, bkt };
}
// Upload to /data (and the bucket): step 10 and the pod drawer's Files tab.
function uploadBox(hasBucket, after, compact, who) {
  const fileIn = h("input", { type: "file" });
  const rename = h("input", { type: "text", placeholder: "Name on VAST (optional)", spellcheck: "false" });
  const toBucket = h("input", { type: "checkbox", checked: !!hasBucket, disabled: !hasBucket });
  const upBtn = h("button", { class: "btn", text: "Upload" });
  const picked = h("span", { class: "small mono" });
  fileIn.addEventListener("change", () => { picked.textContent = fileIn.files.length ? `${fileIn.files[0].name} (${bytes(fileIn.files[0].size)})` : ""; });
  const drop = h("div", { class: "drop" + (compact ? " compact" : "") }, "Drop a file here, or choose one: ", fileIn);
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); if (e.dataTransfer.files.length) { fileIn.files = e.dataTransfer.files; fileIn.dispatchEvent(new Event("change")); } });
  const send = async (file, name) => {
    if (file.size > 20 * 1024 * 1024) return toast("Files up to 20 MB", true);
    const fd = new FormData(); fd.append("file", file, file.name); fd.append("to_bucket", toBucket.checked ? "true" : "false"); fd.append("rename", name || "");
    upBtn.disabled = true; upBtn.textContent = "Uploading…";
    try { const r = await api("POST", `/api/demo/${S.profile}/upload`, fd, true); toast("Written: " + r.written.join(" and ")); fileIn.value = ""; rename.value = ""; picked.textContent = ""; await after(); }
    catch (e) { toast(e.message, true); }
    upBtn.disabled = false; upBtn.textContent = "Upload";
  };
  upBtn.addEventListener("click", () => { if (!fileIn.files.length) return toast("Choose a file first", true); send(fileIn.files[0], rename.value.trim()); });
  const sample = h("button", { class: "btn ghost", text: "Create a sample file", onclick: () => {
    const now = new Date(); const name = `hello-vast-${now.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    send(new File([`Hello from k8s-manager.\nWritten at ${now.toString()}\nthrough ${who || "the demo pod"}.\n`], name, { type: "text/plain" }), name);
  } });
  return h("div", {}, drop, h("p", { class: "picked" }, picked),
    h("div", { class: "row upl" }, rename, h("label", { class: "check", title: hasBucket ? "" : "This pod has no bucket" }, toBucket, "Also copy it to the S3 bucket"), upBtn, sample),
    h("p", { class: "muted small", text: "Up to 20 MB. The file is written into the pod's /data, which is the VAST view; the copy to the bucket goes through S3 from inside the pod." }));
}
async function drawPodFiles(body) {
  const s = S.km.sel;
  const load = async () => {
    body.replaceChildren(h("div", { class: "muted", text: "Reading the files through the pod…" }));
    try {
      const f = await api("GET", `/api/demo/${S.profile}/files`);
      if (S.km.tab !== "files" || S.km.sel !== s) return;
      if (!f.pod || f.pod.status !== "Running") { body.replaceChildren(h("div", { class: "notice info", text: "The demo pod is not running, so its files cannot be read." })); return; }
      const t = demoFileTables(f, load);
      const up = h("div", { class: "card upload-card" + (f.files.length ? " hidden" : "") }, h("h2", { text: "Upload a file" }), uploadBox(!!f.bucket, load, true));
      body.replaceChildren(
        h("div", { class: "row" }, h("span", { class: "small" }, `${f.files.length} file${f.files.length === 1 ? "" : "s"} on /data`,
          f.bucket ? `, ${f.bucket.objects ? f.bucket.objects.length : 0} in the bucket` : "", f.df ? "  ·  " + f.df : ""),
          h("span", { class: "grow" }), h("button", { class: "btn ghost small", text: "⟳ Refresh", onclick: load }),
          h("button", { class: "btn small", text: "⬆ Upload", onclick: () => { up.classList.toggle("hidden"); } })),
        up,
        f.pod.name !== s.name ? h("div", { class: "notice info", text: `Read through the running demo pod ${f.pod.name}.` }) : null,
        f.error ? h("div", { class: "notice bad", text: f.error }) : null,
        h("h2", {}, h("span", { class: "badge csi", text: "CSI" }), "  On the VAST volume (/data)"),
        f.mount ? h("p", { class: "mono small muted", text: f.mount }) : null, t.vol,
        f.bucket ? h("h2", {}, h("span", { class: "badge cosi", text: "COSI" }), "  In the S3 bucket") : null,
        f.bucket ? h("p", { class: "mono small muted", text: `${f.bucket.bucket || ""}  ·  ${f.bucket.endpoint || ""}` }) : null, t.bkt,
        h("p", { class: "muted small", text: "Downloads go through the pod, up to 100 MB per file. Deleting removes the file from VAST, not only from this pod." }));
    } catch (e) { body.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
  };
  load();
}
// ---------- elbencho benchmark on the demo pod's VAST volume (Benchmark tab, demo pod only)
const BENCH_DIR = "/data/elbencho";
const sizeBytes = (v) => { const m = /^(\d+)([KMG])$/.exec(v); return m ? Number(m[1]) * { K: 1024, M: 1048576, G: 1073741824 }[m[2]] : 0; };
function benchCmd(o, mode) {
  return ["elbencho", ...(mode === "write" ? ["-w", "-d"] : ["-r"]), "-t", o.threads, "-n", "1", "-N", o.files, "-s", o.size, "-b", o.block,
    ...(o.direct ? ["--direct"] : []), ...(o.lat ? ["--lat"] : []), "--nolive", BENCH_DIR].join(" ");
}
// elbencho prints rows such as "WRITE  Throughput MiB/s :  612  598" (first done, last done): keep the last column.
function benchResults(lines) {
  const out = {}; let phase = "";
  for (const l of lines) {
    const m = /^(\S*)\s+([^:]+?)\s*:\s*(.+)$/.exec(l);
    if (!m) continue;
    if (m[1] && /^[A-Z][A-Z/]+$/.test(m[1])) phase = m[1];
    if (!phase || !["WRITE", "READ"].includes(phase)) continue;
    const vals = m[3].trim().split(/\s+/); const last = vals[vals.length - 1];
    (out[phase] = out[phase] || {})[m[2]] = last;
  }
  return out;
}
function benchCards(res) {
  const pick = (r, re) => { const k = Object.keys(r).find((x) => re.test(x)); return k ? r[k] : null; };
  return Object.entries(res).map(([phase, r]) => h("div", { class: "bench-res" }, h("div", { class: "bench-ph", text: phase }),
    ...[["Throughput", pick(r, /MiB\/s|MB\/s/), "MiB/s"], ["IOPS", pick(r, /IOPS/), ""], ["Elapsed", pick(r, /Elapsed/), ""], ["Total", pick(r, /Total MiB/), "MiB"]]
      .filter((x) => x[1] !== null).map(([t, v, u]) => h("div", { class: "bench-kpi" }, h("b", { text: v }), h("span", { text: `${t}${u ? " (" + u + ")" : ""}` })))));
}
async function followJob(id, onView, alive) {
  let next = 0;
  for (;;) {
    const v = await api("GET", `/api/jobs/${id}?start=${next}`);
    next = v.next; onView(v);
    if (v.status !== "running" || !alive()) return v.status;
    await new Promise((r) => setTimeout(r, 800));
  }
}
function drawBench(body) {
  const s = S.km.sel;
  const pod = S.pods.find((x) => x.namespace === s.namespace && x.name === s.name) || { containers: s.containers };
  const alive = () => S.km.tab === "bench" && S.km.sel === s && document.body.contains(body);
  if (!pod.containers.includes("bench")) {
    const add = h("button", { class: "btn", text: "Add elbencho to the demo pod" });
    const log = h("pre", { class: "out hidden" });
    add.onclick = async () => {
      add.disabled = true; log.classList.remove("hidden"); log.textContent = "";
      try {
        const j = await api("POST", `/api/demo/${S.profile}/bench/install`);
        const st = await followJob(j.id, (v) => { log.textContent += v.lines.map((l) => l + "\n").join(""); log.scrollTop = 1e9; }, () => true);
        if (st !== "ok") { add.disabled = false; return toast("Adding elbencho " + st, true); }
        toast("elbencho added: the demo pod was replaced");
        await kmLoad(); const np = S.pods.find((x) => isDemoPod(x) && x.containers.includes("bench") && x.status === "Running");
        if (np) openDrawer(np, "bench");
      } catch (e) { add.disabled = false; toast(e.message, true); }
    };
    body.replaceChildren(h("div", { class: "notice info" }, "This demo pod was created before the benchmark existed, so it has no elbencho container."),
      h("p", { text: "Adding it updates the Deployment: the pod is replaced by one with a third container, bench (breuner/elbencho:v3.4-1), which mounts the same VAST volume at /data. The files on /data and in the bucket stay on VAST. The first start pulls the image." }),
      add, log);
    return;
  }
  S.bench = S.bench || { threads: "4", files: "2", size: "64M", block: "1M", direct: true, lat: false };
  const o = S.bench;
  const sel = (k, opts, label) => h("label", { class: "bench-f" }, h("span", { text: label }),
    h("select", { onchange: (e) => { o[k] = e.target.value; upd(); } }, ...opts.map((v) => h("option", { value: v, text: v, selected: String(o[k]) === v || null }))));
  const chk = (k, label, title) => h("label", { class: "check", title }, h("input", { type: "checkbox", checked: o[k], onchange: (e) => { o[k] = e.target.checked; upd(); } }), label);
  const total = h("div", { class: "small" }), cmdW = h("pre", { class: "out cmd" }), cmdR = h("pre", { class: "out cmd" });
  const out = h("pre", { class: "out bench-out", text: "Output appears here while elbencho runs." });
  const res = h("div", { class: "bench-cards" });
  const btns = {
    write: h("button", { class: "btn", text: "✍ Write", title: "Write the files with elbencho" }),
    read: h("button", { class: "btn", text: "📖 Read", title: "Read the files a write run made, with the same settings" }),
    both: h("button", { class: "btn ghost", text: "▶ Write, then read" }),
    clean: h("button", { class: "btn ghost danger-text", text: "🧹 Delete benchmark files" }),
    stop: h("button", { class: "btn danger hidden", text: "■ Stop" }),
  };
  function upd() {
    const bytesAll = Number(o.threads) * Number(o.files) * sizeBytes(o.size);
    total.replaceChildren(`${Number(o.threads) * Number(o.files)} files, ${bytes(bytesAll)} in total, in ${BENCH_DIR}. `,
      h("span", { class: bytesAll > 900 * 1048576 ? "bad-text" : "muted", text: bytesAll > 900 * 1048576 ? "More than fits on the 1 GiB demo volume." : "The demo volume holds 1 GiB." }));
    cmdW.textContent = "$ " + benchCmd(o, "write"); cmdR.textContent = "$ " + benchCmd(o, "read");
    if (sizeBytes(o.block) > sizeBytes(o.size)) total.append(h("div", { class: "bad-text", text: "The block size is larger than the file size." }));
  }
  const busy = (on) => { Object.entries(btns).forEach(([k, b]) => { if (k === "stop") b.classList.toggle("hidden", !on); else b.disabled = on; }); };
  const lines = [];
  async function start(path, payload, label) {
    busy(true);
    try {
      const j = await api("POST", path, payload);
      S.benchJob = j.id; btns.stop.onclick = () => api("POST", `/api/jobs/${j.id}/cancel`).catch(() => {});
      out.textContent = ""; lines.length = 0;
      const st = await followJob(j.id, (v) => {
        lines.push(...v.lines); out.textContent += v.lines.map((l) => l + "\n").join(""); out.scrollTop = 1e9;
        res.replaceChildren(...benchCards(benchResults(lines)));
      }, alive);
      if (alive()) busy(false);
      if (st !== "ok" && st !== "running") toast(`${label} ${st}`, true);
      return st;
    } catch (e) { busy(false); toast(e.message, true); return "failed"; }
  }
  const run = (mode) => start(`/api/demo/${S.profile}/bench`, { mode, ...o, threads: Number(o.threads), files: Number(o.files) }, "elbencho " + mode);
  btns.write.onclick = () => run("write");
  btns.read.onclick = () => run("read");
  btns.both.onclick = async () => { const allRes = []; if (await run("write") !== "ok") return; allRes.push(...lines); if (await run("read") === "ok") { lines.unshift(...allRes); res.replaceChildren(...benchCards(benchResults(lines))); } };
  btns.clean.onclick = () => {
    const go2 = h("button", { class: "btn danger", text: "Delete", onclick: () => { closeModal(); start(`/api/demo/${S.profile}/bench/clean`, undefined, "Delete"); } });
    modal(h("div", {}, h("h3", { text: "Delete the benchmark files" }), h("p", { text: `This deletes ${BENCH_DIR} on the VAST volume. Uploaded files are not touched.` }),
      h("div", { class: "btns" }, h("button", { class: "btn ghost", text: "Cancel", onclick: closeModal }), go2)));
  };
  upd();
  body.replaceChildren(
    h("p", { class: "small", text: "elbencho writes and reads files on the demo pod's VAST volume (/data), from the pod's bench container. With the VAST NFS client, the traffic spreads over nconnect connections to every VIP." }),
    h("div", { class: "bench-form" }, sel("threads", ["1", "2", "4", "8", "16"], "Threads"), sel("files", ["1", "2", "4", "8", "16"], "Files per thread"),
      sel("size", ["4M", "16M", "32M", "64M", "128M", "256M"], "File size"), sel("block", ["4K", "64K", "256K", "1M", "4M"], "Block size"),
      chk("direct", "Direct I/O", "--direct: bypass the page cache, so reads come from VAST and not from memory"), chk("lat", "Latency", "--lat: also show I/O latency")),
    total, h("div", { class: "small muted", text: "Write" }), cmdW, h("div", { class: "small muted", text: "Read" }), cmdR,
    h("div", { class: "row upl" }, btns.write, btns.read, btns.both, h("span", { class: "grow" }), btns.clean, btns.stop),
    res, out,
    h("p", { class: "muted small", text: "Runs one at a time, up to 30 minutes, and is recorded in the Log tab. Read uses the files of the last write: keep the same threads, files and size." }));
  // re-attach to a run that is still going, for example after the tab was closed
  if (S.benchJob) api("GET", `/api/jobs/${S.benchJob}?start=0`).then((v) => {
    if (v.status !== "running" || !alive()) return;
    busy(true); btns.stop.onclick = () => api("POST", `/api/jobs/${v.id}/cancel`).catch(() => {});
    out.textContent = ""; lines.length = 0;
    followJob(v.id, (w) => {
      lines.push(...w.lines); out.textContent += w.lines.map((l) => l + "\n").join(""); out.scrollTop = 1e9;
      res.replaceChildren(...benchCards(benchResults(lines)));
    }, alive).then(() => { if (alive()) busy(false); }).catch(() => {});
  }).catch(() => {});
}
function drawShell(body) {
  const s = S.km.sel;
  const sel = h("select", {}, ...s.containers.map((c) => h("option", { value: c, text: c })));
  const inp = h("input", { type: "text", value: "ls -la /data", spellcheck: "false" });
  const out = h("pre", { class: "out", text: "Run a command in the container. Output appears here." });
  const exec = async () => {
    out.textContent = "$ " + inp.value + "\n…";
    try {
      const r = await api("POST", `/api/k8s/${S.profile}/pods/${s.namespace}/${s.name}/exec`, { container: sel.value, command: inp.value });
      out.textContent = "$ " + inp.value + "\n" + (r.stdout || "") + (r.stderr ? "\n" + r.stderr : "") + (r.rc ? `\n[exit ${r.rc}]` : "");
    } catch (e) { out.textContent = e.message; }
  };
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter") exec(); });
  const presets = ["ls -la /data", "df -h /data", "grep ' /data ' /proc/mounts", "ls -la /cosi", "hostname"];
  // The VAST NFS client's version is a parameter of the sunrpc module, which /sys shows inside any container.
  const VERSION_CMD = `v=$(cat /sys/module/sunrpc/parameters/nfs_bundle_version 2>/dev/null); if [ -n "$v" ]; then echo "VAST NFS client $v, loaded by KMM on this node (kernel $(uname -r))"; else echo "in-tree Linux NFS client: the VAST NFS client is not loaded on this node (kernel $(uname -r))"; fi`;
  // Multipath and nconnect of one NFS mount: its options in /proc/mounts, and its connections in mountstats.
  const multipathCmd = (dir) => `m=$(grep " ${dir} " /proc/mounts); [ -n "$m" ] || { echo "${dir} is not mounted"; exit 1; }; ` +
    `echo "mount:       $(echo "$m" | cut -d' ' -f1)"; ` +
    `for k in vers proto nconnect remoteports addr; do echo "$m" | cut -d' ' -f4 | tr ',' '\\n' | grep "^$k=" | sed 's/=/: /' | awk -F': ' '{printf "%-12s %s\\n", $1":", $2}'; done; ` +
    `echo "connections: $(awk -v d=" mounted on ${dir} with fstype nfs" '/^device /{f=index($0,d)>0} f && $1=="xprt:"' /proc/self/mountstats | wc -l)"; ` +
    `if echo "$m" | grep -q remoteports=; then echo "multipath:   on (VAST NFS client)"; else echo "multipath:   off"; fi`;
  // One button per VAST CSI volume claim of the pod: lists the files on it, in a container that mounts it.
  const uploads = h("div", { class: "presets" });
  const pod = S.pods.find((x) => x.namespace === s.namespace && x.name === s.name);
  if (pod && pod.csi.length) {
    api("GET", `/api/k8s/${S.profile}/pods/${s.namespace}/${s.name}`).then((d) => {
      for (const claim of pod.csi) {
        const vol = d.volumes.find((v) => v.type === "PersistentVolumeClaim" && v.source === claim);
        if (!vol) continue;
        const where = d.containers.map((c) => ({ c: c.name, m: c.mounts.find((m) => m.volume === vol.name) })).filter((x) => x.m);
        if (!where.length) continue;
        uploads.append(h("button", { class: "btn small", title: `Lists the files on the VAST volume ${s.namespace}/${claim}`,
          text: `📂 Uploaded files (${s.namespace}/${claim})`, onclick: () => {
            const pick = where.find((x) => x.c === sel.value) || where[0];
            sel.value = pick.c;
            const dir = pick.m.path.replace(/'/g, "");
            inp.value = `cd '${dir}' && ls -la && echo && echo "$(find . -maxdepth 1 -type f | wc -l) files, $(du -sh . | cut -f1) used, on $(grep " ${dir} " /proc/mounts | cut -d' ' -f1)"`;
            exec();
          } }),
          h("button", { class: "btn small", title: `Shows nconnect, remoteports and the NFS connections of the VAST volume ${s.namespace}/${claim}`,
            text: `🔀 Multipath + nconnect (${s.namespace}/${claim})`, onclick: () => {
              const pick = where.find((x) => x.c === sel.value) || where[0];
              sel.value = pick.c; inp.value = multipathCmd(pick.m.path.replace(/['"$\\` ]/g, "")); exec();
            } }));
      }
    }).catch(() => {});
  }
  uploads.append(h("button", { class: "btn small", title: "The VAST NFS client version on this pod's node, or the in-tree client",
    text: "🧩 VAST NFS driver version", onclick: () => { inp.value = VERSION_CMD; exec(); } }));
  body.replaceChildren(h("div", { class: "row" }, "Container ", sel), uploads,
    h("div", { class: "presets" }, ...presets.map((c) => h("button", { class: "btn ghost small", text: c, onclick: () => { inp.value = c; exec(); } }))),
    h("div", { class: "shell-in" }, inp, h("button", { class: "btn", text: "Run", onclick: exec })), out,
    h("p", { class: "muted small", text: "Runs sh -c in the container, once per command, with a 30 second limit." }));
  inp.focus();
}

// ---------- 9 views on VAST
function vViews() {
  const lock = lockBox("views");
  const out = h("div", {});
  const scope = h("select", {}, h("option", { value: "demo", text: "The demo pod's volume and bucket" }), h("option", { value: "all", text: "All VAST volumes and buckets" }));
  const btn = h("button", { class: "btn", text: "Look up on VAST", disabled: !!lock, onclick: () => needSecret("vms", look) });
  async function look() {
    if (btn.classList.contains("is-running")) return;
    btn.disabled = true; btn.classList.add("is-running"); scope.disabled = true;
    btn.replaceChildren(h("span", { class: "spinner" }), " Looking up…");
    // What the server does, in order; shown one after another while waiting.
    const stages = ["Reading the volumes and buckets from Kubernetes", "Asking VMS for the views of the tenant",
      "Asking VMS for the quotas", "Matching each claim to its VAST view"];
    const stageEl = h("span", { text: stages[0] }), timeEl = h("span", { class: "mono muted", text: "0 s" });
    const skel = () => h("div", { class: "map" }, h("div", { class: "side skel" }, h("i"), h("i"), h("i")),
      h("div", { class: "arrow", text: "⇄" }), h("div", { class: "side vast-side skel" }, h("i"), h("i"), h("i"), h("i")));
    out.replaceChildren(h("div", { class: "lookup" }, h("span", { class: "spinner dark" }), stageEl, h("span", { class: "grow" }), timeEl),
      skel(), skel());
    const t0 = Date.now();
    const tick = setInterval(() => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      timeEl.textContent = sec + " s";
      stageEl.textContent = stages[Math.min(stages.length - 1, Math.floor(sec / 2))] + "…";
    }, 500);
    try { S.views = await api("GET", `/api/vast/${S.profile}/views?scope=${scope.value}`); drawViews(out); renderNav(); }
    catch (e) { out.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
    finally {
      clearInterval(tick);
      btn.classList.remove("is-running"); btn.disabled = false; scope.disabled = false; btn.textContent = "Look up on VAST";
    }
  }
  if (S.views) drawViews(out);
  return page("9. Views on VAST", "Looks up, read-only, the VAST views that the drivers created for the Kubernetes claims.",
    "each Kubernetes volume is a VAST view with a quota, and each bucket is an S3 view, in the tenant and under the chosen path.", lock,
    lock ? null : nfsCheckCard(),
    h("div", { class: "row" }, scope, btn), h("p"), out);
}
// ---------- multipath check: how the demo pod's volume is really mounted, read inside the pod
function nfsCheckCard() {
  const body = h("div", {}, h("div", { class: "lookup" }, h("span", { class: "spinner dark" }), h("span", { text: "Reading the demo pod's NFS mount…" })));
  const again = h("button", { class: "btn ghost small", text: "⟳ Check again", onclick: () => load() });
  const card = h("div", { class: "card" }, h("div", { class: "row card-head" }, h("h2", { text: "Multipath check" }),
    h("span", { class: "muted small", text: "the demo pod's /data, read inside the pod" }), h("span", { class: "grow" }), again), body);
  const load = async () => {
    again.disabled = true;
    try { drawNfsCheck(body, await api("GET", `/api/demo/${S.profile}/nfs`)); }
    catch (e) { body.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
    finally { again.disabled = false; }
  };
  load();
  return card;
}
function nfsPathDiagram(r) {
  const multi = r.mode === "multipath";
  const all = multi && r.vips.length ? r.vips : [r.server || "VIP"];
  const shown = all.slice(0, 8), more = all.length - shown.length;
  const W = 460, rowH = 32, top = 30, H = Math.max(110, top + shown.length * rowH + (more ? 20 : 0) + 8);
  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "nfsdiag", role: "img",
    "aria-label": multi ? `NFS from ${r.pod.node} to ${all.length} VIPs` : `NFS from ${r.pod.node} to ${all[0]}` });
  g.append(svg("text", { x: 10, y: 16, class: "ttl" }, multi ? `VIPs in remoteports (${all.length})` : "VIP"),
    svg("text", { x: W - 10, y: 16, class: "ttl", "text-anchor": "end" }, "Demo pod's node"));
  const ny = top + (shown.length * rowH) / 2 - 22;
  shown.forEach((ip, i) => {
    const y = top + i * rowH;
    g.append(svg("line", { x1: 150, y1: y + 12, x2: W - 150, y2: ny + 22, class: "ln" + (multi ? " mp live" : "") }),
      svg("rect", { x: 10, y, width: 140, height: 24, rx: 4, class: "vip" }),
      svg("text", { x: 80, y: y + 16, class: "lbl", "text-anchor": "middle" }, ip));
  });
  if (more) g.append(svg("text", { x: 80, y: top + shown.length * rowH + 10, class: "lbl", "text-anchor": "middle" }, `+ ${more} more`));
  g.append(svg("rect", { x: W - 150, y: ny, width: 140, height: 44, rx: 4, class: "box" }),
    svg("text", { x: W - 80, y: ny + 19, class: "lbl", "text-anchor": "middle" }, r.pod.node || "node"),
    svg("text", { x: W - 80, y: ny + 35, class: "lbl", "text-anchor": "middle" }, r.vastnfs ? `VAST NFS ${r.vastnfs}` : "in-tree NFS"));
  return g;
}
function drawNfsCheck(body, r) {
  if (!r.pod) return body.replaceChildren(h("div", { class: "muted", text: "No demo pod. Create it in step 8, then check again." }));
  if (r.pod.status !== "Running") return body.replaceChildren(h("div", { class: "notice warn", text: `The demo pod is ${r.pod.status}: its mount cannot be read now.` }));
  if (r.error && !r.mounted) return body.replaceChildren(h("div", { class: "notice bad", text: r.error }));
  if (!r.mounted) return body.replaceChildren(h("div", { class: "notice warn", text: "/data is not an NFS mount in the demo pod." }));
  const node = r.pod.node;
  const status = r.mode === "multipath"
    ? h("div", { class: "notice ok" }, h("b", { text: "VAST multipath is active for this pod. " }),
      `KMM loaded the VAST NFS client ${r.vastnfs || ""} on ${node}, and /data is mounted with nconnect=${r.nconnect} over ${r.vips.length || "the"} VIPs of the pool (remoteports). The kernel lists ${r.transports.length} NFS connection${r.transports.length === 1 ? "" : "s"} for this mount.`)
    : r.vastnfs
      ? h("div", { class: "notice warn" }, h("b", { text: "VAST NFS is loaded, but this volume is not multipath. " }),
        `KMM works on ${node} (VAST NFS ${r.vastnfs}), but /data was mounted without the multipath options. Configure CSI again (step 7), then create the demo pod again (11.2, then 8).`)
      : h("div", { class: "notice info" }, h("b", { text: "In-tree NFS client: " }),
        `/data uses ${r.transports.length || 1} connection${r.transports.length > 1 ? "s" : ""} to ${r.server}. For multipath, install the VAST NFS client in step 6.1, configure CSI again, and recreate the demo pod.`);
  const chipEl = r.mode === "multipath" ? chip("ok", "multipath active") : r.mode === "nconnect" ? chip("info", `nconnect=${r.nconnect}, one VIP`) : chip("off", "single connection");
  const rows = [["Pod", `${r.pod.namespace}/${r.pod.name}`], ["Node", node], ["NFS client", r.vastnfs ? `VAST NFS ${r.vastnfs} (loaded by KMM)` : "in-tree Linux NFS client"],
    ["Mounted from", r.device], ["NFS version", r.vers || "–"], ["nconnect", String(r.nconnect)],
    ["remoteports", r.remoteports ? `${r.remoteports}  (${r.vips.length} VIPs)` : "–"],
    ["Connections", `${r.transports.length} ${(r.proto || "tcp").toUpperCase()} connections for this mount`]];
  body.replaceChildren(h("div", { class: "row" }, chipEl), status,
    h("div", { class: "grid2" }, h("div", {}, nfsPathDiagram(r)),
      h("dl", { class: "kv" }, ...rows.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { class: "mono small", text: v })]))),
    h("details", {}, h("summary", { class: "small muted", text: "All mount options" }), h("pre", { class: "mono small wrap", text: r.options.join(",") })));
}
function drawViews(out) {
  const v = S.views;
  const side = (title, badge, rows, extra) => h("div", { class: "side" + (badge === "vast" ? " vast-side" : "") },
    h("h4", {}, badge === "csi" ? h("span", { class: "badge csi", text: "CSI" }) : badge === "cosi" ? h("span", { class: "badge cosi", text: "COSI" }) : h("span", { class: "chip run", text: "VAST" }), title),
    h("dl", { class: "kv" }, ...rows.filter(([, val]) => val !== undefined && val !== null && val !== "").flatMap(([k, val]) => [h("dt", { text: k }), h("dd", { class: "mono small" }, val)])), extra || null);
  const login = v.login || {};
  const items = [
    h("div", { class: "notice " + (login.tenant_admin ? "ok" : "warn") }, login.tenant_admin ? `The token sees only tenant ${v.tenant}: a Tenant Admin, as the drivers need.` :
      `The token sees tenants: ${(login.tenants_visible || []).join(", ")}. The drivers need a Tenant Admin of ${v.tenant}.`),
    h("p", { class: "muted small", text: `VMS ${v.vms}: ${v.tenant_views} views visible to this token.  Open VMS: https://${v.vms}/` })];
  for (const vol of v.volumes) {
    const view = vol.views[0], q = vol.quotas[0];
    items.push(h("div", { class: "map" },
      side("Kubernetes volume", "csi", [["Claim", vol.claim], ["Volume", vol.pv]]),
      h("div", { class: "arrow", text: "⇄" }),
      view ? side("VAST view", "vast", [["Path", view.path], ["Protocols", (view.protocols || []).join(", ")], ["View id", view.id],
        ["Policy", typeof view.policy === "object" ? JSON.stringify(view.policy) : view.policy], ["Tenant", view.tenant_name],
        ["Quota", q ? `${bytes(q.hard_limit)} limit, ${bytes(q.used) || "0 B"} used` : "none found"]])
        : side("VAST view", "vast", [["Result", "not found"]], h("div", { class: "notice warn small", text: "No view ends with this volume's name. It may still be being created." }))));
  }
  for (const b of v.buckets) {
    const view = b.views[0];
    items.push(h("div", { class: "map" },
      side("Kubernetes bucket", "cosi", [["Bucket claim", b.claim], ["Bucket", b.bucket]]),
      h("div", { class: "arrow", text: "⇄" }),
      view ? side("VAST S3 bucket view", "vast", [["Path", view.path], ["Bucket", view.bucket], ["Protocols", (view.protocols || []).join(", ")],
        ["Owner", view.bucket_owner], ["View id", view.id], ["Tenant", view.tenant_name]])
        : side("VAST S3 bucket view", "vast", [["Result", "not found"]])));
  }
  if (!v.volumes.length && !v.buckets.length) items.push(h("div", { class: "empty", text: "No VAST volumes or buckets in this scope. Create the demo pod in step 8." }));
  out.replaceChildren(...items);
}

// ---------- 10 files and persistence
function vFiles() {
  const lock = lockBox("files");
  const box = h("div", {}, h("div", { class: "muted", text: "Loading the demo pod…" }));
  const load = async () => {
    try { S.files = await api("GET", `/api/demo/${S.profile}/files`); drawFiles(box); }
    catch (e) { box.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
  };
  S.filesLoad = load; S.filesBox = box;
  if (!lock) load();
  return page("10. Files and persistence", "Upload a file to the VAST volume (and the bucket), restart the pod, and list the files from the new pod.",
    "the data lives on VAST, not in the pod: a new pod on any node sees the same files and objects.", lock, box);
}
function drawFiles(box) {
  const f = S.files, pod = f.pod;
  if (!pod) { box.replaceChildren(h("div", { class: "notice info" }, "No demo pod yet. ", h("button", { class: "btn small", text: "Go to step 8", onclick: () => go("pods") }))); return; }
  const tables = demoFileTables(f, () => S.filesLoad()), fileTable = tables.vol;
  let bucketBox = null;
  if (f.bucket) {
    bucketBox = h("div", { class: "card" }, h("h2", {}, h("span", { class: "badge cosi", text: "COSI" }), "  In the S3 bucket"),
      h("p", { class: "mono small muted", text: `${f.bucket.bucket || ""}  ·  ${f.bucket.endpoint || ""}` }),
      tables.bkt);
  }
  const persist = S.persist;
  const persistBox = persist ? h("div", { class: "card" }, h("h2", { text: "Persistence check" }),
    h("div", { class: "persist" },
      h("div", { class: "podbox old" }, h("b", { text: "Before" }), h("div", { class: "mono", text: persist.old }), h("div", { class: "small", text: `${persist.files.length} files, on ${persist.node}` })),
      h("div", { class: "arrow", text: "→" }),
      h("div", { class: "podbox" + (persist.verified ? " new" : "") }, h("b", { text: "After restart" }), h("div", { class: "mono", text: persist.new || "starting…" }),
        h("div", { class: "small", text: persist.verified ? `${persist.found} of ${persist.files.length} files still there, on ${persist.newNode}` : "waiting for the new pod…" }))),
    persist.verified ? h("div", { class: "notice " + (persist.found === persist.files.length ? "ok" : "bad"),
      text: persist.found === persist.files.length ? "✓ The new pod sees every file: the data is on VAST, not in the pod." : "Some files are missing." }) : null) : null;
  box.replaceChildren(
    h("div", { class: "card" }, h("div", { class: "row" }, dot(statusKind(pod.status)), h("b", { class: "mono", text: pod.name }), chip(statusKind(pod.status), pod.status),
      h("span", { class: "muted", text: "on " + pod.node }), h("span", { class: "grow" }),
      h("button", { class: "btn ghost", text: "⟳ Refresh", onclick: () => S.filesLoad() }),
      h("button", { class: "btn", text: "↻ Restart the pod", disabled: pod.status !== "Running", onclick: persistTest })),
      f.mount ? h("p", { class: "small" }, h("span", { class: "badge csi", text: "CSI" }), "  /data is mounted from VAST: ", h("span", { class: "mono", text: f.mount }), f.df ? "  ·  " + f.df : "") : null,
      f.error ? h("div", { class: "notice bad", text: f.error }) : null),
    persistBox,
    h("div", { class: "grid2" }, h("div", { class: "card" }, h("h2", {}, h("span", { class: "badge csi", text: "CSI" }), "  On the VAST volume (/data)"), fileTable), bucketBox),
    h("div", { class: "card" }, h("h2", { text: "Upload a file" }), uploadBox(!!f.bucket, () => S.filesLoad(), false, `pod ${pod.name} on ${pod.node}`)));
}
async function persistTest() {
  const f = S.files;
  confirmTyped("Restart the demo pod", [`Pod ${f.pod.name} is deleted. The Deployment starts a new pod, possibly on another node, and the file list is read again from the new pod.`], "restart", async () => {
    S.persist = { old: f.pod.name, node: f.pod.node, files: f.files.map((x) => x.name), new: null, verified: false };
    if (S.filesBox) drawFiles(S.filesBox);
    try { await api("POST", `/api/demo/${S.profile}/restart`); } catch (e) { toast(e.message, true); return; }
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (S.step !== "files") return;
      let r; try { r = await api("GET", `/api/demo/${S.profile}/files`); } catch (e) { continue; }
      if (r.pod && r.pod.name !== S.persist.old && r.pod.status === "Running" && !r.error) {
        S.files = r; const names = new Set(r.files.map((x) => x.name));
        Object.assign(S.persist, { new: r.pod.name, newNode: r.pod.node, verified: true, found: S.persist.files.filter((n) => names.has(n)).length });
        renderMain(); renderNav(); return;
      }
    }
    toast("The new pod did not start within 3 minutes. Check step 8", true);
  }, false);
}

// ---------- 11 clean up
function vCleanup() {
  const st = S.state, ns = S.prof.demo_namespace;
  const vastNs = new Set([...(st.vast_pvcs || []), ...(st.bucket_claims || [])].map((x) => x.split("/")[0]));
  const protectedNs = ["default", "kube-system", "kube-public", "kube-node-lease", "vast-csi", "vast-cosi"];
  const others = [...vastNs].filter((n) => n !== ns);
  const picks = others.filter((n) => !protectedNs.includes(n)).map((n) => h("label", { class: "check" }, h("input", { type: "checkbox", value: n, checked: true }), `also namespace ${n} (all its pods, claims and data)`));
  const stuck = others.filter((n) => protectedNs.includes(n));
  const driversIn = st.csi_installed || st.cosi_installed;
  const claimsLeft = (st.vast_pvs || []).length + (st.buckets || []).length;
  const busy = jobRunning();
  const extraNs = () => picks.map((l) => l.querySelector("input")).filter((i) => i.checked).map((i) => i.value);
  const taskBtn = (label, action, onclick, disabled) => h("button", { class: "btn danger" + (busy && runningAction() === action ? " is-running" : ""), text: label,
    "data-run": action, "data-lock": disabled || "", disabled: busy || !!disabled, title: disabled || "", onclick });

  // 11.1 uploaded files
  const filesInfo = h("div", { class: "muted small", text: st.api ? "Looking for the demo pod…" : "" });
  let filesLock = st.api ? "" : "The cluster does not answer";
  const filesBtn = taskBtn("Delete the uploaded files", "cleanup.files", () => confirmTyped("11.1 Delete the uploaded files", [
    `Deletes every file in /data on the demo pod's VAST volume, and every object in its S3 bucket, in namespace ${ns}.`,
    "The volume, the bucket and their views stay until 11.2."], "delete",
  () => startTask(`/api/cleanup/${S.profile}/files`, { confirm: "delete" }, () => S.step === "cleanup" && renderMain())), filesLock);
  const lookFiles = () => {
    filesInfo.textContent = "Looking for the demo pod…";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return; done = true;
      filesInfo.replaceChildren("The demo pod did not answer within 30 s. ",
        h("button", { class: "btn ghost small", text: "Retry", onclick: lookFiles }));
    }, 30000);
    api("GET", `/api/demo/${S.profile}/files`).then((f) => {
      if (done) return; done = true; clearTimeout(timer);
      if (!f.pod || f.pod.status !== "Running") {
        filesInfo.textContent = f.pod ? `The demo pod is ${f.pod.status}: the files cannot be reached now.` : "No demo pod: nothing was uploaded through k8s-manager.";
        filesBtn.dataset.lock = "No running demo pod"; syncActions(); return;
      }
      const objs = f.bucket ? f.bucket.objects.length : 0;
      filesInfo.replaceChildren(h("span", { class: "badge csi", text: "CSI" }), ` ${f.files.length} files in /data   `,
        f.bucket ? h("span", { class: "badge cosi", text: "COSI" }) : null, f.bucket ? ` ${f.bucket.error ? "bucket not readable" : objs + " objects in the bucket"}` : "",
        f.files.length ? h("div", { class: "mono small", text: f.files.map((x) => x.name).slice(0, 12).join("   ") + (f.files.length > 12 ? "   …" : "") }) : null);
      if (!f.files.length && !objs) { filesBtn.dataset.lock = "Nothing to delete"; syncActions(); }
      else { filesBtn.dataset.lock = ""; syncActions(); }
    }).catch((e) => {
      if (done) return; done = true; clearTimeout(timer);
      filesInfo.replaceChildren(e.message + " ", h("button", { class: "btn ghost small", text: "Retry", onclick: lookFiles }));
    });
  };
  if (st.api) lookFiles();
  const s0 = h("div", { class: "substep" }, h("h3", { text: "11.1  Delete the uploaded files" }),
    h("p", { class: "muted", text: "Deletes the files uploaded to the VAST view (the demo volume at /data) and the objects in the demo bucket, then checks that both are empty." }),
    filesInfo, h("p"), h("div", { class: "row" }, filesBtn, lastResult("cleanup.files")));

  // 11.2 pods, volumes and buckets
  const step1 = () => new Promise((resolve) => {
    const extra = extraNs();
    confirmTyped("11.2 Clean up the pods", [
      `Deletes namespace ${ns}${extra.length ? " and " + extra.join(", ") : ""}: the pods, then the bucket accesses, bucket claims and volume claims.`,
      "This deletes their views, quotas, buckets and data on VAST."], "delete",
    () => startTask(`/api/cleanup/${S.profile}/workloads`, { confirm: "delete", namespaces: extra }, resolve));
  });
  const s1 = h("div", { class: "substep" }, h("h3", {}, "11.2  Clean up the pods", claimsLeft ? chip("warn", `${claimsLeft} VAST volumes or buckets`) : chip("ok", "nothing on VAST")),
    h("p", { class: "muted", text: "Deletes the demo pod and its volume and bucket, and optionally other namespaces with VAST claims. Then checks VAST that the views are gone." }),
    ...picks, stuck.length ? h("div", { class: "notice warn", text: `VAST claims in ${stuck.join(", ")} must be deleted by hand.` }) : null,
    h("div", { class: "row" }, taskBtn("Clean up the pods", "cleanup.workloads", step1, st.api ? "" : "The cluster does not answer"), lastResult("cleanup.workloads")));

  // 11.3 drivers
  const lock2 = !driversIn ? "The drivers are not installed" : claimsLeft ? "VAST volumes or buckets still exist: do 11.2 first" : "";
  const s2 = h("div", { class: "substep" + (lock2 ? " locked" : "") }, h("h3", {}, "11.3  Clean up the CSI and COSI drivers", driversIn ? chip("warn", "installed") : chip("ok", "removed")),
    h("p", { class: "muted", text: "Removes both drivers, their credentials and classes, the COSI CRDs and controller, and Helm." }),
    lock2 && driversIn ? h("div", { class: "lockbox", text: "🔒 " + lock2 }) : null,
    actionRow("Remove the drivers", "vast.revert", { word: "revert", danger: true, disabled: lock2, lines: ["Removes the VAST CSI and COSI drivers and Helm from the cluster."] }));

  // 11.4 VAST NFS client (KMM)
  const kmmIn = !!st.kmm_installed || workersOf(st).some((n) => n.vastnfs);
  const lockK = !kmmIn ? "The VAST NFS client is not installed" : st.demo_exists ? "The demo pod still mounts its volume: do 11.2 first" : "";
  const sK = h("div", { class: "substep" + (lockK ? " locked" : "") }, h("h3", {}, "11.4  Remove the VAST NFS client (KMM)", kmmIn ? chip("warn", "installed") : chip("ok", "not installed")),
    h("p", { class: "muted", text: "Unloads the VAST NFS client from the workers, then removes the registry, the KMM operator and cert-manager that 6.1 added. The workers use the in-tree NFS client again at the next mount." }),
    lockK && kmmIn ? h("div", { class: "lockbox", text: "🔒 " + lockK }) : null,
    actionRow("Remove the VAST NFS client", "kmm.revert", { word: "revert", danger: true, disabled: lockK,
      lines: [`Unloads the VAST NFS client from ${S.prof.worker_1} and ${S.prof.worker_2} and removes KMM, cert-manager and the registry.`] }));

  // 11.5 RKE2
  const restore = h("input", { type: "checkbox", checked: S.restoreDocker !== false, onchange: (e) => { S.restoreDocker = e.target.checked; } });
  const lock3 = driversIn ? "Remove the drivers (11.3) first" : kmmIn ? "Remove the VAST NFS client (11.4) first" : !st.kubeconfig ? "No cluster in this profile" : "";
  const s3 = h("div", { class: "substep" + (lock3 ? " locked" : "") }, h("h3", {}, "11.5  Uninstall the RKE2 cluster", st.kubeconfig ? chip("warn", "installed") : chip("ok", "removed")),
    h("p", { class: "muted", text: "Removes RKE2 from the three VMs, back to the baseline saved by install." }),
    h("label", { class: "check" }, restore, "Restore Docker and the containers that install stopped (--restore-docker)"),
    lock3 && st.kubeconfig ? h("div", { class: "lockbox", text: "🔒 " + lock3 }) : null,
    actionRow("Uninstall RKE2", "rke2.revert", { word: "revert", danger: true, disabled: lock3, extra: () => ({ restore_docker: restore.checked }),
      lines: [`Removes RKE2 and everything in it from ${S.prof.control_plane}, ${S.prof.worker_1} and ${S.prof.worker_2}.`] }),
    h("p"), actionRow("Reboot the VMs", "rke2.reboot", { word: "reboot", ghost: true, disabled: st.kubeconfig ? "Uninstall RKE2 first" : "",
      lines: ["Reboots the three VMs to clear kernel modules and network state left in memory."] }));

  const all = h("button", { class: "btn danger ghost", text: "Clean up all five in order", "data-run": "cleanup.all", "data-lock": st.api ? "" : "The cluster does not answer",
    disabled: busy || !st.api, onclick: () => {
      confirmTyped("Clean up everything", ["Runs 11.1 to 11.5 in order and stops at the first failure.", `Deletes the uploaded files and the demo data on VAST, removes the drivers and the VAST NFS client, and uninstalls RKE2 from ${S.prof.control_plane}, ${S.prof.worker_1} and ${S.prof.worker_2}.`], "everything", async () => {
        const extra = extraNs();
        const runP = (fn) => new Promise((resolve) => fn(resolve));
        let f = null;
        try { f = await api("GET", `/api/demo/${S.profile}/files`); } catch (e) { f = null; }
        let s;
        if (f && f.pod && f.pod.status === "Running" && (f.files.length || (f.bucket && f.bucket.objects.length))) {
          s = await runP((r) => startTask(`/api/cleanup/${S.profile}/files`, { confirm: "delete" }, r));
          if (s !== "ok") return toast("Stopped: 11.1 " + s, true);
        }
        s = await runP((r) => startTask(`/api/cleanup/${S.profile}/workloads`, { confirm: "delete", namespaces: extra }, r));
        if (s !== "ok") return toast("Stopped: 11.2 " + s, true);
        if (S.state.csi_installed || S.state.cosi_installed) {
          s = await runP((r) => run("vast.revert", { confirm: "revert" }, r));
          if (s !== "ok") return toast("Stopped: 11.3 " + s, true);
        }
        if (S.state.kmm_installed || workersOf(S.state).some((n) => n.vastnfs)) {
          s = await runP((r) => run("kmm.revert", { confirm: "revert" }, r));
          if (s !== "ok") return toast("Stopped: 11.4 " + s, true);
        }
        s = await runP((r) => run("rke2.revert", { confirm: "revert", restore_docker: restore.checked }, r));
        toast(s === "ok" ? "Clean-up complete. Reboot the VMs to finish." : "Stopped: 11.5 " + s, s !== "ok");
      });
    } });
  return page("11. Clean up", "Five steps, in this order. Each is locked until the one before it is done, based on what is really on the cluster.",
    "the whole demo can be removed and replayed, leaving nothing behind on the VMs or on VAST.",
    s0, s1, s2, sK, s3, h("div", { class: "row" }, all),
    h("div", { class: "notice info", text: "Not done here, on VAST: leftover bucket-... users of failed buckets (Local Users), tokens that were exposed, and the Tenant Admin, role, VIP pool and policies, which a replay reuses." }));
}

// ---------- Architecture: the app's parts, presented one step at a time
// Each part of the diagram has an id. A presentation step lists the ids it highlights; the rest is dimmed.
const ARCH_STEPS = [
  { t: "The whole picture", ids: [], go: null,
    p: ["One web page on your computer builds and demonstrates the whole setup.",
      "Left: k8s-manager on your computer. Middle: the RKE2 cluster on three VMs. Right: the VAST cluster.",
      "Use ▶ Next, the arrow keys or a presenter clicker to walk through it."] },
  { t: "The browser", ids: ["browser", "e-ui"], go: "targets",
    p: ["The page is plain HTML, CSS and JavaScript: no build step, no framework.",
      "It calls the local server's REST API with a per-start session token, and polls the cluster state every few seconds.",
      "Steps 1 to 11 unlock as the real cluster state allows, so the demo always follows what is really there."] },
  { t: "The local server", ids: ["server", "guard", "profiles_py", "secrets"], go: null,
    p: ["FastAPI on 127.0.0.1:58080: only this computer can reach it.",
      "Every request is checked: Host header, session token, and a strict Content-Security-Policy.",
      "The SSH password and VMS token live in memory only. They are never written to disk and are masked in all output."] },
  { t: "Jobs, logs and the profile", ids: ["jobs", "disk", "e-run", "e-disk"], go: "log",
    p: ["The job runner starts one script at a time and streams its output to the console.",
      "Every run, task and shell command is saved in profiles/NAME/logs: the Log tab shows them, also after a restart.",
      "The profile folder holds the settings, the kubeconfig, the generated driver YAML and the logs."] },
  { t: "Build the cluster (steps 2 to 5)", ids: ["scripts", "e-ssh", "e-ssh2", "cp", "workers"], go: "install",
    p: ["rke2.sh logs in to the three VMs over SSH and sudo, checks them, and saves a baseline of each.",
      "It installs RKE2: one control plane and two workers, with SELinux and the firewall handled.",
      "The baseline lets step 11 put each VM back exactly as it was."] },
  { t: "VAST CSI and COSI drivers (steps 6 and 7)", ids: ["scripts", "e-ssh", "e-ssh2", "drivers", "e-drv", "vms", "views"], go: "vast",
    p: ["vast.sh installs Helm and the VAST CSI (NFS volumes) and COSI (S3 buckets) drivers, version 2.7.4.",
      "Configure stores a Tenant Admin token in the cluster and creates the storage and bucket classes.",
      "From then on the drivers ask VMS for a view with a quota per volume claim, and an S3 bucket view per bucket claim."] },
  { t: "VAST NFS multipath client with KMM (step 6.1)", ids: ["scripts", "e-ssh", "e-ssh2", "cp", "workers", "e-pull"], go: "kmm",
    p: ["kmm.sh installs cert-manager, Kernel Module Management and a small registry on the control plane.",
      "KMM builds the VAST NFS client for the workers' exact kernel inside the cluster, pushes it to the registry, and loads it on each worker.",
      "Based on VAST's KMM package for OpenShift, adapted for RKE2."] },
  { t: "The Kubernetes manager (step 8)", ids: ["kube", "demo", "e-k8s", "cp", "workers", "demopod"], go: "pods",
    p: ["kube.py talks to the Kubernetes API with the profile's kubeconfig: pods, images, volumes, buckets, nodes.",
      "demo.py creates the demo pod: a VAST volume at /data (CSI) and S3 bucket keys at /cosi (COSI).",
      "Logs, a shell, restart and delete, all from the page. Only the demo pod can be restarted or deleted."] },
  { t: "The data path", ids: ["demopod", "workers", "vips", "e-nfs", "views"], go: "files",
    p: ["The demo pod's files go over NFS straight from the worker to the VAST VIPs; its objects go over S3.",
      "With the VAST NFS client, one mount uses nconnect=8 connections spread over every VIP of the pool (remoteports).",
      "Files and objects stay on VAST when the pod restarts: step 10 proves it."] },
  { t: "Views on VAST (step 9)", ids: ["vastapi", "e-vms", "vms", "views", "demo"], go: "views",
    p: ["vastapi.py asks VMS, read-only, which view and quota belong to each Kubernetes claim.",
      "It checks that the token is a Tenant Admin of one tenant only.",
      "The multipath check reads the demo pod's mount inside the pod: KMM version, nconnect, remoteports, connections."] },
  { t: "Records and replay", ids: ["disk", "export", "jobs", "e-disk"], go: "log",
    p: ["Save YAMLs + script keeps a copy of every YAML file and the start-to-end script in the logs folder.",
      "export.py writes a bash script with the profile's settings that runs the same steps without the app.",
      "Shareable YAML lets clients set up CSI and COSI themselves."] },
  { t: "Clean up (step 11)", ids: ["scripts", "e-ssh", "e-ssh2", "cp", "workers", "drivers", "views", "demopod"], go: "cleanup",
    p: ["In order: uploaded files, then the demo claims (their views and data on VAST), then the drivers, then the VAST NFS client, then RKE2.",
      "Each step refuses to run while something would be left behind on VAST.",
      "Then a reboot: the VMs are back to their baseline, ready to replay the demo."] },
];
function archDiagram() {
  const W = 1200, H = 590;
  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "arch-svg", role: "img", "aria-label": "Architecture of k8s-manager" });
  g.append(svg("defs", {}, svg("marker", { id: "arch-arrow", viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" },
    svg("path", { d: "M0,0 L10,5 L0,10 z", class: "arrowhead" }))));
  const frame = (x, y, w, h, t) => g.append(svg("rect", { x, y, width: w, height: h, rx: 12, class: "frame" }), svg("text", { x: x + 14, y: y + 22, class: "frame-t" }, t));
  frame(10, 30, 510, 552, "Your computer"); frame(545, 30, 370, 552, "RKE2 cluster: 3 VMs"); frame(935, 30, 255, 552, "VAST cluster");
  const box = (id, x, y, w, h, title, lines, cls = "") => {
    const b = svg("g", { class: "part " + cls, "data-id": id }, svg("rect", { x, y, width: w, height: h, rx: 8 }),
      svg("text", { x: x + 12, y: y + 22, class: "t" }, title));
    lines.forEach((l, i) => b.append(svg("text", { x: x + 12, y: y + 42 + i * 17, class: "l" }, l)));
    g.append(b); return b;
  };
  const sub = (id, x, y, w, file, what) => g.append(svg("g", { class: "part sub", "data-id": id }, svg("rect", { x, y, width: w, height: 30, rx: 6 }),
    svg("text", { x: x + 10, y: y + 19, class: "f" }, file), svg("text", { x: x + 108, y: y + 19, class: "l" }, what)));
  const edge = (id, d, label, lx, ly, cls = "") => {
    const e = svg("g", { class: "part edge " + cls, "data-id": id }, ...[].concat(d).map((dd) => svg("path", { d: dd, class: "ln", "marker-end": "url(#arch-arrow)" })));
    if (label) e.append(svg("text", { x: lx, y: ly, class: "el", "text-anchor": "middle" }, label));
    g.append(e);
  };
  // edges first, so the boxes sit on top of them
  edge("e-ui", "M220,140 H238", "", 0, 0);
  edge("e-run", "M252,201 H236 V300 H222", "", 0, 0);
  edge("e-disk", "M372,366 V398", "", 0, 0);
  edge("e-ssh", "M220,330 H230 V383 H532 V381 H558", "SSH + sudo", 455, 377);
  edge("e-ssh2", "M532,383 V130 H558", "", 0, 0);
  edge("e-k8s", "M493,236 H548 V160 H558", "", 0, 0);
  edge("e-vms", "M450,66 V16 H1062 V64", "VMS REST API: read-only lookups (step 9)", 760, 12);
  edge("e-drv", "M810,251 H930 V256 H948", "views, quotas", 850, 243);
  edge("e-pull", "M893,196 V304", "", 0, 0, "dash");
  const pills = [0, 1, 2, 3, 4].map((i) => 392 + i * 34);
  edge("e-nfs", pills.map((y) => `M900,${381 + (y - 460) / 8} L948,${y + 13}`), "", 0, 0, "fan");
  // your computer
  box("browser", 30, 66, 190, 150, "Browser", ["the k8s-manager page", "index.html · app.js", "app.css, no build step", "REST + JSON, token", "polls the state"]);
  box("server", 240, 66, 265, 300, "k8s-manager server", ["FastAPI · 127.0.0.1:58080"], "big");
  sub("guard", 252, 116, 241, "main.py", "API + guard");
  sub("profiles_py", 252, 151, 241, "profiles.py", "profiles, secrets");
  sub("jobs", 252, 186, 241, "jobs.py", "job runner + logs");
  sub("kube", 252, 221, 241, "kube.py", "Kubernetes API");
  sub("demo", 252, 256, 241, "demo.py", "demo pod, files, S3");
  sub("vastapi", 252, 291, 241, "vastapi.py", "VMS, read-only");
  sub("export", 252, 326, 241, "export.py", "start-to-end script");
  box("scripts", 30, 240, 190, 150, "scripts/ (bash)", ["rke2.sh  RKE2", "vast.sh  CSI + COSI", "kmm.sh   VAST NFS", "over SSH + sudo", "started by jobs.py"]);
  box("secrets", 30, 410, 190, 160, "Secrets", ["SSH password", "VMS API token", "in memory only", "masked in all output", "gone when the app stops"]);
  box("disk", 240, 400, 265, 170, "profiles/NAME/", ["profile.json · profile.env", "state/  kubeconfig, known_hosts", "generated/  driver YAML", "logs/  every run + saved copies"]);
  // cluster
  box("cp", 560, 66, 340, 130, "control-plane", ["API server :6443 · etcd", "cert-manager · KMM operator", "registry :30500 (VAST NFS image)", "RKE2 baseline for revert"]);
  box("drivers", 560, 216, 250, 70, "VAST CSI + COSI 2.7.4 (Helm)", ["controller · provisioner · node pods"]);
  const w = svg("g", { class: "part", "data-id": "workers" });
  for (const [i, x] of [[1, 560], [2, 735]]) {
    w.append(svg("rect", { x, y: 306, width: 165, height: 150, rx: 8 }), svg("text", { x: x + 12, y: 328, class: "t" }, `worker-${i}`));
    ["CSI node pod", "KMM worker pod", "VAST NFS client", "(kernel modules)"].forEach((l, j) => w.append(svg("text", { x: x + 12, y: 348 + j * 17, class: "l" }, l)));
  }
  g.append(w);
  box("demopod", 560, 476, 340, 92, "Demo pod  k8sm-demo/vast-demo", ["shell: /data = VAST volume (CSI)", "s3: /cosi = bucket keys (COSI)", "on a worker"]);
  // VAST
  box("vms", 950, 66, 225, 120, "VMS", ["REST API :443", "tenant, Tenant Admin token", "views · quotas · buckets"]);
  box("views", 950, 206, 225, 110, "Views", ["NFS view + quota per volume", "S3 bucket view per bucket", "under the CSI / COSI paths"]);
  const v = box("vips", 950, 336, 225, 232, "VIP pool", ["NFS (multipath) + S3 data"]);
  pills.forEach((y, i) => v.append(svg("rect", { x: 968, y, width: 190, height: 26, rx: 5, class: "pill" }), svg("text", { x: 1063, y: y + 17, class: "l", "text-anchor": "middle" }, `VIP ${i + 1}`)));
  return g;
}
// ---------- Data flow: Kubernetes to VAST views, drawn like VAST's Data Flow page (columns joined by curves).
// Each flow is a chain of node ids, left to right. Hovering a node or picking a scenario isolates the flows through it.
const FLOW_TYPES = { api: ["Kubernetes API (control)", "#7aa2ff"], vms: ["VMS REST API", "#e57a8a"], kmm: ["VAST NFS client (KMM)", "#e0b25a"],
  nfs: ["NFS data (multipath)", "#9ccc65"], s3: ["S3 data", "#b39ddb"] };
const FLOW_SCENES = [
  { k: "", t: "Everything", p: "How Kubernetes reaches VAST views: the tools on the left, the cluster in the middle, VAST on the right. Hover any box to isolate its flows." },
  { k: "drv", t: "1. Install drivers", p: "Helm (vast.sh) sends the VAST CSI and COSI charts to the API server. Their controllers run in the vast-csi and vast-cosi namespaces, and a CSI node pod runs on every worker." },
  { k: "kmm", t: "2. VAST NFS client", p: "kmm.sh adds cert-manager and the KMM operator. The Module vastnfs in vast-kmm makes KMM build the client for the workers' kernel, push it to the registry on :30500, and load it on each worker." },
  { k: "vol", t: "3. Volume → NFS view", p: "kubectl creates the PVC demo-data in k8sm-demo. The VAST CSI controller sees it and asks VMS for an NFS view with a quota under the CSI path." },
  { k: "bkt", t: "4. Bucket → S3 view", p: "kubectl creates the BucketClaim demo-bucket. The VAST COSI driver asks VMS for an S3 bucket view and a user, and the keys come back as a Secret." },
  { k: "data", t: "5. Pod data path", p: "The scheduler puts the pod vast-demo on a worker. The kubelet and the CSI node pod mount the view: NFS goes from the worker to every VIP of the pool (nconnect + remoteports), S3 goes to the VIPs as well. Data never passes through the control plane." },
  { k: "app", t: "6. k8s-manager", p: "This app reads the cluster through the API server (kube.py), and asks VMS read-only which view and quota belong to each claim (vastapi.py, step 9)." },
];
function ipList(spec) { // remoteports value "a-b~c" to a list of IPs
  const num = (ip) => ip.split(".").reduce((s, x) => s * 256 + Number(x), 0), str = (v) => [3, 2, 1, 0].map((k) => Math.floor(v / 256 ** k) % 256).join(".");
  const out = [];
  for (const part of String(spec || "").split("~")) {
    const [a, b] = part.split("-");
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(a || "")) continue;
    for (let v = num(a), e = b ? num(b) : num(a); v <= e && out.length < 256; v++) out.push(str(v));
  }
  return out;
}
function flowModel(st) {
  const ns = new Set(st.namespaces || []), has = (x) => (st.api ? ns.has(x) : null);
  const wk = workersOf(st).length ? workersOf(st) : [S.prof?.worker_1 || "worker-1", S.prof?.worker_2 || "worker-2"].map((name) => ({ name }));
  const rp = (st.nfs_mount_options || []).find((o) => o.startsWith("remoteports="));
  const vips = ipList(rp && rp.slice(12)), shownV = vips.length ? vips.slice(0, 6) : ["VIP 1", "VIP 2", "VIP 3", "VIP 4"];
  const pvc = (st.vast_pvcs || []).length, bkt = (st.buckets || []).length;
  const n = (id, t, s, ok = null) => ({ id, t, s, ok });
  const W = wk.map((w, i) => "w" + i), V = shownV.map((_, i) => "v" + i);
  const cols = [
    { t: "Users & tools", n: [n("kubectl", "kubectl", "admin · kubeconfig"), n("helm", "Helm", "vast.sh: CSI + COSI charts"), n("k8sm", "k8s-manager", "this app · scripts over SSH")] },
    { t: "Control plane", n: [n("api", "kube-apiserver :6443", "etcd · scheduler · controllers", st.api ? true : null)] },
    { t: "Namespaces", n: [n("ns-demo", "k8sm-demo", "the demo app", has("k8sm-demo")), n("ns-csi", "vast-csi", "CSI driver", has("vast-csi")),
      n("ns-cosi", "vast-cosi", "COSI driver", has("vast-cosi")), n("ns-kmm", "vast-kmm", "Module + registry", has("vast-kmm")),
      n("ns-kmmop", "kmm-operator-system", "KMM operator", has("kmm-operator-system")), n("ns-cm", "cert-manager", "certificates", has("cert-manager"))] },
    { t: "Objects", n: [n("pvc", "PVC demo-data", "storage class vast-nfs", st.api ? (st.vast_pvcs || []).includes("k8sm-demo/" + "demo-data") : null),
      n("bc", "BucketClaim demo-bucket", "bucket class vast-s3", st.api ? (st.bucket_claims || []).includes("k8sm-demo/demo-bucket") : null),
      n("pod", "Pod vast-demo", "/data NFS · /cosi S3 keys", st.api ? !!st.demo_exists : null), n("module", "Module vastnfs", "one build per kernel", st.api ? !!st.kmm_installed : null)] },
    { t: "Drivers & operators", n: [n("csi", "VAST CSI controller", "creates view + quota", st.api ? !!st.csi_installed : null),
      n("cosi", "VAST COSI driver", "creates bucket + user", st.api ? !!st.cosi_installed : null), n("kmmop", "KMM operator", "builds + loads modules", has("kmm-operator-system")),
      n("cm", "cert-manager", "webhook TLS for KMM", has("cert-manager")), n("reg", "registry :30500", "VAST NFS image", st.api ? !!st.kmm_installed : null)] },
    { t: "Worker nodes", n: wk.map((w, i) => n(W[i], w.name, "kubelet · CSI · " + (w.vastnfs ? "VAST NFS" : "in-tree NFS"), w.status ? w.status === "Ready" : null)) },
    { t: "VAST cluster", count: 1 + (vips.length || shownV.length), n: [n("vms", "VMS :443", "REST API · Tenant Admin"),
      ...shownV.map((ip, i) => n(V[i], ip, i === shownV.length - 1 && vips.length > shownV.length ? `VIP pool · +${vips.length - shownV.length} more` : "VIP pool"))] },
    { t: "Views", n: [n("vnfs", "NFS view + quota", st.api ? `${pvc} volume${pvc === 1 ? "" : "s"} · CSI path` : "one per volume claim", st.api ? pvc > 0 : null),
      n("vs3", "S3 bucket view", st.api ? `${bkt} bucket${bkt === 1 ? "" : "s"} · COSI path` : "one per bucket claim", st.api ? bkt > 0 : null)] },
  ];
  // A flow is one chain; "@type" in it changes the colour of the links after it.
  const F = [];
  const f = (k, sc, ...p) => F.push({ k, sc, p });
  f("api", "vol", "kubectl", "api", "ns-demo", "pvc", "csi", "@vms", "vms", "vnfs");
  f("api", "bkt", "kubectl", "api", "ns-demo", "bc", "cosi", "@vms", "vms", "vs3");
  f("api", "drv", "helm", "api", "ns-csi", "csi"); f("api", "drv", "helm", "api", "ns-cosi", "cosi");
  W.forEach((w) => f("api", "drv", "helm", "api", "ns-csi", w));
  f("kmm", "kmm", "k8sm", "api", "ns-cm", "cm"); f("kmm", "kmm", "k8sm", "api", "ns-kmmop", "kmmop");
  W.forEach((w) => { f("kmm", "kmm", "k8sm", "api", "ns-kmm", "module", "kmmop", w); f("kmm", "kmm", "k8sm", "api", "ns-kmm", "module", "reg", w); });
  W.forEach((w) => V.forEach((v) => { f("api", "data", "kubectl", "api", "ns-demo", "pod", "@nfs", w, v, "vnfs"); f("api", "data", "kubectl", "api", "ns-demo", "pod", "@nfs", w, v, "@s3", "vs3"); }));
  f("api", "app", "k8sm", "api"); f("vms", "app", "k8sm", "vms", "vnfs"); f("vms", "app", "k8sm", "vms", "vs3");
  return { cols, F };
}
function flowDiagram(st) {
  const { cols, F } = flowModel(st);
  const NW = 156, NH = 44, GAP = 12, W = 1480, top = 58, X = (i) => 14 + i * ((W - 28 - NW) / (cols.length - 1));
  const maxN = Math.max(...cols.map((c) => c.n.length)), H = top + maxN * (NH + GAP) + 6;
  const pos = {};
  cols.forEach((c, i) => {
    const y0 = top + ((maxN - c.n.length) * (NH + GAP)) / 2;
    c.n.forEach((nd, j) => { pos[nd.id] = { x: X(i), y: y0 + j * (NH + GAP), nd }; });
  });
  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "flow-svg", role: "img", "aria-label": "Data flow from Kubernetes to VAST views" });
  cols.forEach((c, i) => g.append(svg("text", { x: X(i) + NW / 2, y: 22, class: "fh", "text-anchor": "middle" }, `${c.t} (${c.count || c.n.length})`)));
  g.append(svg("line", { x1: 8, x2: W - 8, y1: 38, y2: 38, class: "fsep" }));
  // one path per pair of nodes, shared by every flow that passes there
  const edges = new Map();
  F.forEach((fl, fi) => {
    let k = fl.k, prev = null;
    fl.ids = [];
    for (const x of fl.p) {
      if (x[0] === "@") { k = x.slice(1); continue; }
      fl.ids.push(x);
      if (prev) {
        const key = prev + ">" + x;
        if (!edges.has(key)) edges.set(key, { a: prev, b: x, k, flows: new Set() });
        edges.get(key).flows.add(fi);
      }
      prev = x;
    }
  });
  const eg = svg("g", {}), ng = svg("g", {});
  for (const [key, e] of edges) {
    const a = pos[e.a], b = pos[e.b]; if (!a || !b) continue;
    const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2, mx = (x1 + x2) / 2;
    eg.append(svg("path", { d: `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`, class: "fe", stroke: FLOW_TYPES[e.k][1], "data-key": key }));
  }
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  for (const { x, y, nd } of Object.values(pos)) {
    const ng1 = svg("g", { class: "fn" + (nd.ok === false ? " off" : ""), "data-id": nd.id, tabindex: "0" },
      svg("title", {}, `${nd.t}: ${nd.s}${nd.ok === false ? " (not there yet)" : nd.ok ? " (present)" : ""}`),
      svg("rect", { x, y, width: NW, height: NH, rx: 4, class: "fbox" }),
      svg("text", { x: x + 9, y: y + 16, class: "ft" }, cut(nd.t, 23)),
      svg("text", { x: x + 9, y: y + 30, class: "fs" }, cut(nd.s, 28)),
      svg("rect", { x: x + 9, y: y + 36, width: NW - 18, height: 3, rx: 1.5, class: "fbar" }));
    if (nd.ok !== false) ng1.append(svg("rect", { x: x + 9, y: y + 36, width: nd.ok ? NW - 18 : (NW - 18) * 0.35, height: 3, rx: 1.5, class: nd.ok ? "fbar ok" : "fbar on" }));
    ng.append(ng1);
  }
  g.append(eg, ng);
  // isolate: the flows through a node, or the flows of a scenario
  g.isolate = (flowIdx, nodeId) => {
    g.classList.toggle("iso", !!flowIdx);
    const on = new Set();
    for (const p of eg.children) {
      const e = edges.get(p.dataset.key), hit = !!flowIdx && [...e.flows].some((i) => flowIdx.has(i));
      p.classList.toggle("on", hit); if (hit) { on.add(e.a); on.add(e.b); }
    }
    for (const nd of ng.children) nd.classList.toggle("on", on.has(nd.dataset.id) || nd.dataset.id === nodeId);
  };
  g.flowsOf = (id) => new Set(F.flatMap((fl, i) => (fl.ids.includes(id) ? [i] : [])));
  g.flowsIn = (sc) => (sc ? new Set(F.flatMap((fl, i) => (fl.sc === sc ? [i] : []))) : null);
  return g;
}
function flowCard() {
  S.flow = S.flow || { sc: "", pin: "" };
  const card = h("div", { class: "card flow-card" }), wrap = h("div", { class: "flow-wrap" });
  const cap = h("p", { class: "flow-cap" }), clear = h("button", { class: "fbtn", text: "⟲ Clear isolation" });
  const scenes = h("div", { class: "flow-scenes" });
  let g;
  const apply = () => {
    const sc = FLOW_SCENES.find((x) => x.k === S.flow.sc) || FLOW_SCENES[0];
    if (S.flow.pin) { g.isolate(g.flowsOf(S.flow.pin), S.flow.pin); cap.textContent = `Isolated: the flows through ${g.querySelector(`[data-id="${S.flow.pin}"] .ft`)?.textContent || S.flow.pin}. Click it again, or Clear isolation, to see everything.`; }
    else { g.isolate(g.flowsIn(sc.k), ""); cap.textContent = sc.p; }
    [...scenes.children].forEach((b) => b.classList.toggle("cur", b.dataset.k === S.flow.sc && !S.flow.pin));
    clear.disabled = !S.flow.pin && !S.flow.sc;
  };
  const draw = () => {
    g = flowDiagram(S.state || {});
    g.addEventListener("mouseover", (e) => { const nd = e.target.closest(".fn"); if (nd && !S.flow.pin) g.isolate(g.flowsOf(nd.dataset.id), nd.dataset.id); });
    g.addEventListener("mouseleave", apply);
    g.addEventListener("click", (e) => { const nd = e.target.closest(".fn"); if (!nd) return; S.flow.pin = S.flow.pin === nd.dataset.id ? "" : nd.dataset.id; apply(); });
    g.addEventListener("keydown", (e) => { const nd = e.target.closest(".fn"); if (nd && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); e.stopPropagation(); nd.dispatchEvent(new MouseEvent("click", { bubbles: true })); } });
    wrap.replaceChildren(g); apply();
  };
  FLOW_SCENES.forEach((x) => scenes.append(h("button", { class: "fbtn", text: x.t, "data-k": x.k, onclick: () => { S.flow.sc = x.k; S.flow.pin = ""; apply(); } })));
  clear.onclick = () => { S.flow.sc = ""; S.flow.pin = ""; apply(); };
  const legend = h("div", { class: "flow-legend" }, ...Object.entries(FLOW_TYPES).map(([k, [t]]) => h("span", {}, h("i", { class: "t-" + k }), t)),
    h("span", {}, h("i", { class: "okbar" }), "present"), h("span", {}, h("i", { class: "offbar" }), "not there yet"));
  const full = h("button", { class: "fbtn", text: "⛶ Full screen", onclick: () => document.fullscreenElement ? document.exitFullscreen() : card.requestFullscreen().catch(() => toast("Full screen is not allowed here", true)) });
  card.append(h("div", { class: "flow-top" }, h("h2", { text: "Data flow: Kubernetes to VAST views" }),
    h("button", { class: "fbtn", text: "↻ Refresh", title: "Redraw with the latest cluster state", onclick: draw }), h("span", { class: "grow" }), clear, full),
    scenes, wrap, cap, legend);
  draw();
  return card;
}
function vArch() {
  S.arch = S.arch || { i: 0, play: false };
  const diagram = archDiagram();
  const title = h("h2", {}), list = h("ul", { class: "arch-points" }), counter = h("span", { class: "muted small" });
  const goBtn = h("button", { class: "btn ghost small" });
  const dots = h("div", { class: "arch-dots" }, ...ARCH_STEPS.map((st, i) => h("button", { class: "dot-btn", title: `${i + 1}. ${st.t}`, text: String(i + 1), onclick: () => show(i) })));
  const prev = h("button", { class: "btn ghost", text: "◀ Prev", onclick: () => show(S.arch.i - 1) });
  const next = h("button", { class: "btn", text: "Next ▶", onclick: () => show(S.arch.i + 1) });
  const play = h("button", { class: "btn ghost", onclick: () => { S.arch.play = !S.arch.play; tick(); } });
  const stage = h("div", { class: "card arch-stage" });
  const full = h("button", { class: "btn ghost", text: "⛶ Full screen", onclick: () => document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen().catch(() => toast("Full screen is not allowed here", true)) });
  function show(i) {
    S.arch.i = Math.max(0, Math.min(ARCH_STEPS.length - 1, i));
    const st = ARCH_STEPS[S.arch.i];
    diagram.classList.toggle("focus", st.ids.length > 0);
    for (const el of diagram.querySelectorAll(".part")) el.classList.toggle("on", st.ids.includes(el.dataset.id));
    title.textContent = `${S.arch.i + 1}. ${st.t}`;
    list.replaceChildren(...st.p.map((t) => h("li", { text: t })));
    counter.textContent = `${S.arch.i + 1} / ${ARCH_STEPS.length}`;
    [...dots.children].forEach((d, j) => d.classList.toggle("cur", j === S.arch.i));
    prev.disabled = S.arch.i === 0; next.disabled = S.arch.i === ARCH_STEPS.length - 1;
    const target = st.go && STEPS.find((x) => x.id === st.go);
    goBtn.classList.toggle("hidden", !target || !S.prof);
    if (target) { goBtn.textContent = `Open ${target.n}. ${target.t} →`; goBtn.onclick = () => go(st.go); }
  }
  function tick() {
    clearTimeout(S.archTimer);
    play.textContent = S.arch.play ? "⏸ Pause" : "⏵ Auto-play";
    if (S.arch.play) S.archTimer = setTimeout(() => {
      if (S.step !== "arch") { S.arch.play = false; return; }
      show(S.arch.i + 1 < ARCH_STEPS.length ? S.arch.i + 1 : 0); tick();
    }, 9000);
  }
  S.archShow = show;
  stage.append(diagram, h("div", { class: "arch-caption" }, h("div", { class: "row" }, title, h("span", { class: "grow" }), counter), list,
    h("div", { class: "row arch-controls" }, prev, next, play, dots, h("span", { class: "grow" }), goBtn, full)));
  show(S.arch.i); tick();
  return page("Architecture", "How k8s-manager is built, and what it drives: the parts on your computer, the RKE2 cluster on three VMs, and the VAST cluster.",
    "how Kubernetes reaches the VAST views, then the whole demo in one picture, presented one part at a time.", flowCard(), stage,
    h("p", { class: "muted small", text: "Keys: → or Space for next, ← for previous, Home for the first step, F for full screen. A presenter clicker works too." }));
}
// Keys for the architecture presentation, also in full screen.
document.addEventListener("keydown", (e) => {
  if (S.step !== "arch" || !S.archShow || ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  const i = S.arch.i;
  if (["ArrowRight", "PageDown", " "].includes(e.key)) { S.archShow(i + 1); e.preventDefault(); }
  else if (["ArrowLeft", "PageUp"].includes(e.key)) { S.archShow(i - 1); e.preventDefault(); }
  else if (e.key === "Home") { S.archShow(0); e.preventDefault(); }
  else if (e.key === "End") { S.archShow(ARCH_STEPS.length - 1); e.preventDefault(); }
  else if (e.key === "f" || e.key === "F") { const st = document.querySelector(".arch-stage"); if (st) document.fullscreenElement ? document.exitFullscreen() : st.requestFullscreen().catch(() => {}); }
});

// ---------- Log tab (list 30%, content 70%)
const YAMLS = "__yamls__";
const ACTION_ICON = (a) => a === "saved" ? "💾" : a.startsWith("rke2.") ? "⎈" : a.startsWith("vast.") ? "▣" : a.startsWith("kmm.") ? "⚙" : a.startsWith("cleanup.") ? "🧹" : a.startsWith("pod.") ? ">_" : a.startsWith("demo.") ? "◉" : "•";
function vLog() {
  S.logv = S.logv || { items: [], sel: "", q: "", status: "", full: true };
  const L = S.logv;
  const q = h("input", { type: "search", placeholder: "Search title or command", value: L.q, oninput: () => { L.q = q.value; drawList(); } });
  const st = h("select", { onchange: () => { L.status = st.value; drawList(); } },
    ...[["", "All"], ["ok", "OK"], ["failed", "Failed"], ["running", "Running"], ["cancelled", "Cancelled"], ["interrupted", "Interrupted"]]
      .map(([v, t]) => h("option", { value: v, text: t, selected: L.status === v || null })));
  const items = h("div", { class: "mail-items" });
  const read = h("div", { class: "mail-read" }, h("div", { class: "mail-empty", text: "Select an execution on the left" }));
  const dayOf = (t) => {
    const d = new Date(t * 1000), today = new Date(); const y = new Date(); y.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return "Today";
    if (d.toDateString() === y.toDateString()) return "Yesterday";
    return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
  };
  const when = (t) => {
    const d = new Date(t * 1000);
    return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : d.toLocaleDateString();
  };
  function drawList() {
    const f = L.q.toLowerCase();
    const rows = L.items.filter((x) => (!L.status || x.status === L.status) &&
      (!f || `${x.title} ${x.command || ""} ${x.action}`.toLowerCase().includes(f)));
    const kids = [h("div", { class: "mail-day", text: "Profile" }),
      h("div", { class: "mail-item pinned" + (L.sel === YAMLS ? " sel" : ""), onclick: () => { L.sel = YAMLS; drawList(); openYamls(); } },
        h("div", { class: "top" }, h("span", { text: "📄" }), h("span", { class: "t", text: "Yamls" }), chip("info", "files")),
        h("div", { class: "sub", text: "YAML files of profile " + S.profile }),
        h("div", { class: "prev", text: "Driver settings and claims from configure, and the demo pod's objects" }))];
    let day = "";
    for (const x of rows) {
      const d = dayOf(x.started || 0);
      if (d !== day) { day = d; kids.push(h("div", { class: "mail-day", text: d })); }
      kids.push(h("div", { class: "mail-item" + (L.sel === x.file ? " sel" : ""), onclick: () => { L.sel = x.file; drawList(); openEntry(x.file); } },
        h("div", { class: "top" }, h("span", { text: ACTION_ICON(x.action || "") }), h("span", { class: "t", text: x.title || x.action }),
          x.status === "running" ? h("span", { class: "chip run" }, h("span", { class: "spinner dark" }), "running") : chip(x.status === "interrupted" ? "warn" : statusKind(x.status), x.status || "?"),
          h("span", { class: "when", text: when(x.started || 0) })),
        h("div", { class: "sub", text: x.command || x.action }),
        x.preview ? h("div", { class: "prev", text: x.preview }) : null));
    }
    if (!rows.length) kids.push(h("div", { class: "mail-day", text: "Executions" }),
      h("div", { class: "empty", text: L.items.length ? "No matches" : "Nothing has run yet in this profile" }));
    items.replaceChildren(...kids);
  }
  async function loadList() {
    try { L.items = (await api("GET", `/api/logs/${S.profile}`)).logs; drawList(); }
    catch (e) { items.replaceChildren(h("div", { class: "notice bad", text: e.message })); }
  }
  async function openLog(file) {
    clearTimeout(L.timer);
    const body = h("div", { class: "mail-body" });
    const head = h("div", { class: "mail-head" });
    read.replaceChildren(head, body);
    let lines = [], next = 0;
    const full = h("input", { type: "checkbox", checked: L.full, onchange: () => { L.full = full.checked; body.querySelectorAll(".l.raw").forEach((el) => el.classList.toggle("hidden", !L.full)); } });
    const poll = async () => {
      if (S.step !== "log" || L.sel !== file) return;
      let m;
      try { m = await api("GET", `/api/logs/${S.profile}/${encodeURIComponent(file)}?start=${next}`); }
      catch (e) { body.replaceChildren(h("div", { class: "notice bad", text: e.message })); return; }
      const near = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
      next = m.next; lines.push(...m.lines);
      for (const line of m.lines) { if (classify(line) !== "cmd") body.append(renderLine(line, L.full)); }
      if (near || lines.length === m.lines.length) body.scrollTop = lines.length === m.lines.length ? 0 : body.scrollHeight;
      const running = m.status === "running";
      const dur = m.ended && m.started ? fmtDur(m.ended - m.started) : running ? fmtDur(Date.now() / 1000 - m.started) + " so far" : "";
      head.replaceChildren(
        h("h2", {}, h("span", { text: m.title || m.action }), running ? h("span", { class: "chip run" }, h("span", { class: "spinner dark" }), "running") : chip(m.status === "interrupted" ? "warn" : statusKind(m.status), m.status)),
        h("div", { class: "meta" }, h("span", { text: "Started " + (m.started ? new Date(m.started * 1000).toLocaleString() : "?") }),
          dur ? h("span", { text: "Took " + dur }) : null, h("span", { text: `${lines.length} lines` }), h("span", { class: "mono", text: m.file })),
        m.command ? h("pre", { text: "$ " + m.command }) : null,
        h("div", { class: "row" }, h("label", { class: "check small" }, full, "Full log"), h("span", { class: "grow" }),
          h("button", { class: "btn ghost small", text: "⧉ Copy", onclick: () => copyText(lines.join("\n")) }),
          h("button", { class: "btn ghost small", text: "⬇ Download", onclick: () => {
            const a = h("a", { href: URL.createObjectURL(new Blob([lines.join("\n") + "\n"], { type: "text/plain" })), download: m.file });
            document.body.append(a); a.click(); a.remove(); } })));
      if (running) L.timer = setTimeout(poll, 1000);
    };
    poll();
  }
  function openEntry(file) {
    const x = L.items.find((i) => i.file === file);
    if (x && x.action === "saved") openSaved(file); else openLog(file);
  }
  async function saveNow() {
    try {
      const r = await api("POST", `/api/logs/${S.profile}/save`);
      toast(`Saved ${r.files} files in the profile's logs folder`);
      await loadList(); L.sel = r.file; drawList(); openSaved(r.file);
    } catch (e) { toast(e.message, true); }
  }
  async function openSaved(file) {
    clearTimeout(L.timer);
    read.replaceChildren(h("div", { class: "mail-empty" }, h("span", { class: "spinner dark" })));
    const base = file.replace(/\.log$/, ""), x = L.items.find((i) => i.file === file) || {};
    let r;
    try { r = await api("GET", `/api/logs/${S.profile}/saved/${encodeURIComponent(base)}`); }
    catch (e) { read.replaceChildren(h("div", { class: "notice bad", text: e.message })); return; }
    if (L.sel !== file) return;
    showFiles(r.files, { title: "Saved YAMLs and script", key: "saved-" + base, zip: `${S.profile}-${base}`,
      meta: ["Saved " + (x.started ? new Date(x.started * 1000).toLocaleString() : ""), r.folder],
      note: "A copy: it stays as it was, also after restarts and clean-up" });
  }
  async function openYamls() {
    clearTimeout(L.timer);
    read.replaceChildren(h("div", { class: "mail-empty" }, h("span", { class: "spinner dark" })));
    let files;
    try { files = (await api("GET", `/api/yamls/${S.profile}`)).files; }
    catch (e) { read.replaceChildren(h("div", { class: "notice bad", text: e.message })); return; }
    if (L.sel !== YAMLS) return;
    showFiles(files, { title: "Yamls", key: "yamls", zip: `${S.profile}-yamls`, meta: ["Profile " + S.profile, "Current files"],
      note: "No passwords or tokens: the token is only in the cluster's secrets", save: true });
  }
  function showFiles(files, o) {
    L.pick = L.pick || {};
    let cur = files.some((f) => f.name === L.pick[o.key]) ? L.pick[o.key] : (files[0] || {}).name;
    const yamlFiles = files.filter((f) => /\.ya?ml$/.test(f.name));
    const all = () => yamlFiles.map((f) => `# ${f.name}  (${f.source})\n${f.content.replace(/\n+$/, "")}`).join("\n---\n") + "\n";
    const save = (name, text) => {
      const a = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/yaml" })), download: name });
      document.body.append(a); a.click(); a.remove();
    };
    const chooser = h("div", { class: "yaml-files" });
    const head = h("div", { class: "mail-head" });
    const body = h("pre", { class: "mail-body yaml-body" });
    const draw = () => {
      const f = files.find((x) => x.name === cur);
      const groups = [...new Set(files.map((x) => x.group))];
      chooser.replaceChildren(...groups.map((g) => h("div", { class: "yaml-group" }, h("div", { class: "yaml-gname", text: g }),
        h("div", { class: "presets" }, ...files.filter((x) => x.group === g).map((x) =>
          h("button", { class: "btn small" + (x.name === cur ? "" : " ghost"), text: x.name.split("/").pop(), onclick: () => { cur = L.pick[o.key] = x.name; draw(); } }))))));
      head.replaceChildren(
        h("h2", {}, h("span", { text: o.title }), chip("info", `${files.length} files`), h("span", { class: "grow" }),
          o.save ? h("button", { class: "btn small", text: "💾 Save YAMLs + script to the log", onclick: saveNow }) : null),
        h("div", { class: "meta" }, ...o.meta.map((m) => h("span", { class: "mono", text: m })), h("span", { text: o.note })),
        chooser,
        f ? h("div", { class: "row" }, h("b", { class: "mono", text: f.name }), h("span", { class: "muted small mono", text: f.source }),
          f.modified ? h("span", { class: "muted small", text: "saved " + new Date(f.modified * 1000).toLocaleString() }) : null,
          h("span", { class: "grow" }),
          h("button", { class: "btn ghost small", text: "⧉ Copy", onclick: () => copyText(f.content) }),
          h("button", { class: "btn ghost small", text: "⬇ Download", onclick: () => save(f.name.replace("/", "-"), f.content) }),
          h("button", { class: "btn ghost small", text: "⬇ All YAMLs", title: "Every YAML file in one multi-document file", onclick: () => save(`${o.zip}.yaml`, all()) })) : null);
      body.textContent = f ? f.content : "No YAML files yet. Configure creates them in step 7.";
      body.scrollTop = 0;
    };
    read.replaceChildren(head, body);
    draw();
  }
  const saveBtn = h("button", { class: "btn small", title: "Save a copy of the YAML files and the start-to-end script in this profile's logs folder", text: "💾 Save YAMLs + script", onclick: saveNow });
  const view = h("div", { class: "mail" }, h("div", { class: "mail-list" }, h("div", { class: "mail-tools" }, q, st), h("div", { class: "mail-tools" }, saveBtn), items), read);
  loadList().then(() => {
    if (!L.sel && L.items.length) { L.sel = L.items[0].file; drawList(); }
    if (L.sel === YAMLS) openYamls(); else if (L.sel) openEntry(L.sel);
  });
  S.refresher = setInterval(() => { if (!document.hidden) loadList(); }, 4000);
  return page("Log", "Every execution in this profile: script runs, tasks, uploads, restarts and shell commands, with their full output. Kept in the profile's logs folder.",
    null, view);
}

// ---------- start
async function loadProfiles() {
  const r = await api("GET", "/api/profiles");
  S.defaults = r.defaults;
  const sel = $("profile-select");
  sel.replaceChildren(...r.profiles.map((n) => h("option", { value: n, text: n, selected: n === S.profile || null })), h("option", { value: "", text: "+ new profile", selected: !S.profile || null }));
  return r.profiles;
}
async function selectProfile(name) {
  S.profile = name; S.prof = null; S.saved = false; S.state = {}; S.last = {}; S.ping = null; S.views = null; S.files = null; S.persist = null; S.pods = [];
  localStorage.setItem("k8sm-profile", name);
  if (name) {
    try { S.prof = await api("GET", `/api/profiles/${name}`); S.saved = true; await refreshState(); }
    catch (e) { S.profile = ""; localStorage.removeItem("k8sm-profile"); }
  }
  if (!S.saved) S.step = "targets";
  if (S.profile) history.replaceState(null, "", `#/${S.profile}/${S.step}`);
  renderAll();
}
$("profile-select").addEventListener("change", (e) => selectProfile(e.target.value));
$("secrets-btn").addEventListener("click", () => S.saved ? secretsModal() : toast("Save a profile first", true));
$("present-btn").addEventListener("click", () => document.body.classList.toggle("present"));
$("restart-btn").addEventListener("click", () => {
  if (jobRunning()) return toast("A task is running. Wait for it or cancel it first", true);
  confirmTyped("Restart k8s-manager", ["The server restarts and the page reloads in a few seconds.",
    "The SSH password and VMS token are forgotten: enter them again afterwards. Profiles, clusters and logs are kept."], "restart", async () => {
    try { await api("POST", "/api/restart", { confirm: "restart" }); } catch (e) { return toast(e.message, true); }
    const b = $("restart-btn"); b.disabled = true; b.replaceChildren(h("span", { class: "spinner" }), " Restarting…");
    // 5 second countdown in a modal, then it closes and the page reloads as soon as the server answers.
    const num = h("div", { class: "count-num", text: "5" });
    const bar = h("div", { class: "count-bar" }, h("span"));
    modal(h("div", { class: "count" }, h("h3", { text: "Restarting k8s-manager" }), num, bar,
      h("p", { class: "muted small", text: "The page reloads when the server is back. Enter the SSH password and VMS token again afterwards." })));
    $("modal-bg").dataset.locked = "1";
    for (let n = 5; n > 0; n--) { num.textContent = String(n); await new Promise((r) => setTimeout(r, 1000)); }
    delete $("modal-bg").dataset.locked; closeModal();
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch("/", { cache: "no-store" }); if (r.ok) { location.reload(); return; } } catch (e) { /* still starting */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
    b.disabled = false; b.textContent = "⟳ Restart app";
    toast("k8s-manager did not come back. Start it again with ./k8s-manager/run.sh", true);
  }, false);
});
$("modal-bg").addEventListener("click", (e) => { if (e.target === $("modal-bg") && !$("modal-bg").dataset.locked) closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("modal-bg").dataset.locked) { closeModal(); } });

(async () => {
  const m = location.hash.match(/^#\/([a-z0-9-]+)\/([a-z]+)$/);
  if (m && STEPS.some((s) => s.id === m[2])) { S.profile = m[1]; S.step = m[2]; }
  const names = await loadProfiles();
  if (S.profile && !names.includes(S.profile)) S.profile = names[0] || "";
  await selectProfile(S.profile);
  setInterval(refreshState, 5000);
})();
