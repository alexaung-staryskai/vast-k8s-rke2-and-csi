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
  { id: "targets", n: "1", t: "Targets", g: "Cluster" },
  { id: "ping", n: "2", t: "Reach the VMs" },
  { id: "preflight", n: "3", t: "RKE2 preflight" },
  { id: "install", n: "4", t: "Install RKE2" },
  { id: "cluster", n: "5", t: "Cluster status" },
  { id: "drivers", n: "6", t: "Install CSI + COSI", g: "VAST" },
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
  if (["rke2.revert", "rke2.reboot", "vast.revert"].includes(a) || a.startsWith("cleanup.")) return "cleanup";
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
    case "vast": return !!(st.csi_configured && st.cosi_configured);
    case "pods": return !!(S.demoPod && S.demoPod.status === "Running");
    case "views": return !!(S.views && S.views.volumes.some((v) => v.views.length));
    case "files": return !!(S.persist && S.persist.verified);
    default: return false;
  }
}
function lockOf(id) {
  const st = S.state;
  if (id === "targets") return "";
  if (id === "log") return S.saved ? "" : "Save a profile first";
  if (!S.saved) return "Save the targets in step 1 first";
  if (["cluster", "drivers", "pods", "views", "files"].includes(id) && !st.api)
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
  if (!S.prof && S.step !== "targets") { S.step = "targets"; }
  const fn = { targets: vTargets, ping: vPing, preflight: vPreflight, install: vInstall, cluster: vCluster,
    drivers: vDrivers, vast: vVast, pods: vPods, views: vViews, files: vFiles, cleanup: vCleanup, log: vLog }[S.step];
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
    const sig = (x, l, c) => JSON.stringify([{ ...x, nodes: (x.nodes || []).map((n) => n.name + n.status) }, l, c]);
    const changed = sig(st, last.last, sec) !== sig(S.state, S.last, S.secrets);
    S.state = st; S.last = last.last; S.running = last.running; S.secrets = sec;
    if (!S.job && last.running) { openJob(last.running.id); }
    updateTop();
    syncActions();
    if (changed && !["targets", "vast", "pods", "files", "log"].includes(S.step)) renderMain();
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
      h("button", { class: "btn ghost small", text: S.secrets.vms ? "Change" : "Enter token", onclick: () => secretsModal(null, "vms") }))));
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
    h("div", { class: "notice info", text: "Use a token of a Tenant Admin. Verify fails for COSI if the token can see other tenants, or if the COSI path is inside an S3 view." }));
}

// ---------- 8 pod manager
const KM_VIEWS = [["Workloads", [["pods", "Pods"]]], ["Storage", [["pvcs", "Volume claims"], ["pvs", "Persistent volumes"], ["buckets", "Buckets"], ["classes", "Storage classes"]]], ["Cluster", [["nodes", "Nodes"]]]];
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
  const counts = { pods: S.pods.length, pvcs: st.pvcs.length, pvs: st.pvs.length, buckets: st.bucket_claims.length, classes: st.storage_classes.length + (st.bucket_classes || []).length, nodes: (S.state.nodes || []).length };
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
    tabs.replaceChildren(...[["overview", "Overview"], ["events", "Events"], ["logs", "Logs"], ["shell", "Shell"]].map(([id, t]) =>
      h("button", { class: S.km.tab === id ? "active" : "", text: t, onclick: () => { S.km.tab = id; draw(); } })));
    body.replaceChildren(h("div", { class: "muted", text: "Loading…" }));
    ({ overview: drawOverview, events: drawEvents, logs: drawLogs, shell: drawShell })[S.km.tab](body);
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
          } }));
      }
    }).catch(() => {});
  }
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
    h("div", { class: "row" }, scope, btn), h("p"), out);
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
  const fileIn = h("input", { type: "file" });
  const rename = h("input", { type: "text", placeholder: "Name on VAST (optional)", spellcheck: "false" });
  const toBucket = h("input", { type: "checkbox", checked: !!f.bucket });
  const upBtn = h("button", { class: "btn", text: "Upload" });
  const drop = h("div", { class: "drop" }, "Drop a file here, or choose one: ", fileIn);
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); if (e.dataTransfer.files.length) { fileIn.files = e.dataTransfer.files; } });
  const send = async (file, name) => {
    const fd = new FormData(); fd.append("file", file, file.name); fd.append("to_bucket", toBucket.checked ? "true" : "false"); fd.append("rename", name || "");
    upBtn.disabled = true; upBtn.textContent = "Uploading…";
    try { const r = await api("POST", `/api/demo/${S.profile}/upload`, fd, true); toast("Written: " + r.written.join(" and ")); await S.filesLoad(); }
    catch (e) { toast(e.message, true); }
    upBtn.disabled = false; upBtn.textContent = "Upload";
  };
  upBtn.addEventListener("click", () => { if (!fileIn.files.length) return toast("Choose a file first", true); send(fileIn.files[0], rename.value.trim()); });
  const sample = h("button", { class: "btn ghost", text: "Create a sample file", onclick: () => {
    const now = new Date(); const name = `hello-vast-${now.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    send(new File([`Hello from k8s-manager.\nWritten at ${now.toString()}\nthrough pod ${pod.name} on ${pod.node}.\n`], name, { type: "text/plain" }), name);
  } });
  const fileTable = f.files.length ? simpleTable(["File on /data", "Size", "Modified"], f.files.sort((a, b) => b.mtime - a.mtime).map((x) =>
    [h("span", { class: "mono", text: x.name }), bytes(x.size), new Date(x.mtime * 1000).toLocaleString()])) : h("div", { class: "empty", text: "No files yet" });
  let bucketBox = null;
  if (f.bucket) {
    bucketBox = h("div", { class: "card" }, h("h2", {}, h("span", { class: "badge cosi", text: "COSI" }), "  In the S3 bucket"),
      h("p", { class: "mono small muted", text: `${f.bucket.bucket || ""}  ·  ${f.bucket.endpoint || ""}` }),
      f.bucket.error ? h("div", { class: "notice bad", text: f.bucket.error }) :
        f.bucket.objects.length ? simpleTable(["Object", "Size", "Modified"], f.bucket.objects.map((o) => [h("span", { class: "mono", text: o.name }), bytes(o.size), o.modified ? new Date(o.modified).toLocaleString() : ""]))
          : h("div", { class: "empty", text: "No objects yet" }));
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
    h("div", { class: "card" }, h("h2", { text: "Upload a file" }), drop, h("p"),
      h("div", { class: "row" }, rename, h("label", { class: "check" }, toBucket, "Also copy it to the S3 bucket"), upBtn, sample),
      h("p", { class: "muted small", text: "Up to 20 MB. The file is written into the pod's /data, which is the VAST view; the copy to the bucket goes through S3 from inside the pod." })));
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

  // 11.4 RKE2
  const restore = h("input", { type: "checkbox", checked: S.restoreDocker !== false, onchange: (e) => { S.restoreDocker = e.target.checked; } });
  const lock3 = driversIn ? "Remove the drivers (11.3) first" : !st.kubeconfig ? "No cluster in this profile" : "";
  const s3 = h("div", { class: "substep" + (lock3 ? " locked" : "") }, h("h3", {}, "11.4  Uninstall the RKE2 cluster", st.kubeconfig ? chip("warn", "installed") : chip("ok", "removed")),
    h("p", { class: "muted", text: "Removes RKE2 from the three VMs, back to the baseline saved by install." }),
    h("label", { class: "check" }, restore, "Restore Docker and the containers that install stopped (--restore-docker)"),
    lock3 && st.kubeconfig ? h("div", { class: "lockbox", text: "🔒 " + lock3 }) : null,
    actionRow("Uninstall RKE2", "rke2.revert", { word: "revert", danger: true, disabled: lock3, extra: () => ({ restore_docker: restore.checked }),
      lines: [`Removes RKE2 and everything in it from ${S.prof.control_plane}, ${S.prof.worker_1} and ${S.prof.worker_2}.`] }),
    h("p"), actionRow("Reboot the VMs", "rke2.reboot", { word: "reboot", ghost: true, disabled: st.kubeconfig ? "Uninstall RKE2 first" : "",
      lines: ["Reboots the three VMs to clear kernel modules and network state left in memory."] }));

  const all = h("button", { class: "btn danger ghost", text: "Clean up all four in order", "data-run": "cleanup.all", "data-lock": st.api ? "" : "The cluster does not answer",
    disabled: busy || !st.api, onclick: () => {
      confirmTyped("Clean up everything", ["Runs 11.1 to 11.4 in order and stops at the first failure.", `Deletes the uploaded files and the demo data on VAST, removes the drivers and uninstalls RKE2 from ${S.prof.control_plane}, ${S.prof.worker_1} and ${S.prof.worker_2}.`], "everything", async () => {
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
        s = await runP((r) => run("rke2.revert", { confirm: "revert", restore_docker: restore.checked }, r));
        toast(s === "ok" ? "Clean-up complete. Reboot the VMs to finish." : "Stopped: 11.4 " + s, s !== "ok");
      });
    } });
  return page("11. Clean up", "Four steps, in this order. Each is locked until the one before it is done, based on what is really on the cluster.",
    "the whole demo can be removed and replayed, leaving nothing behind on the VMs or on VAST.",
    s0, s1, s2, s3, h("div", { class: "row" }, all),
    h("div", { class: "notice info", text: "Not done here, on VAST: leftover bucket-... users of failed buckets (Local Users), tokens that were exposed, and the Tenant Admin, role, VIP pool and policies, which a replay reuses." }));
}

// ---------- Log tab (list 30%, content 70%)
const YAMLS = "__yamls__";
const ACTION_ICON = (a) => a === "saved" ? "💾" : a.startsWith("rke2.") ? "⎈" : a.startsWith("vast.") ? "▣" : a.startsWith("cleanup.") ? "🧹" : a.startsWith("pod.") ? ">_" : a.startsWith("demo.") ? "◉" : "•";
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
