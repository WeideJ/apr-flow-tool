const sections = [
  ["setting", "設定值變化", true],
  ["branch", "條件與迴圈變化", true],
  ["file", "載入、讀取與輸出路徑", true],
  ["argument", "指令引用值變化", false],
  ["reference", "其他文字引用（待確認）", false],
];

export function createImpactReport(requestJson, escape, openSource) {
  const dialog = document.querySelector("#impact-dialog");
  const content = document.querySelector("#impact-content");
  const launch = document.querySelector(".impact-launch");
  const badge = document.querySelector("#impact-count");
  const scope = document.querySelector("#impact-scope");
  const variable = document.querySelector("#impact-variable");
  const mode = document.querySelector("#impact-mode");
  const modeField = document.querySelector("#impact-mode-field");
  const comparison = document.querySelector("#impact-comparison");
  let rows = [];
  let current = {key: ""};
  let session;
  let timer;

  function list(data, beforeLabel, afterLabel) {
    rows = [...data.changes, ...data.references.map(row => ({...row, kind: "reference"}))];
    const groups = sections.map(([kind, title, expanded]) => {
      const matches = rows.map((row, index) => ({row, index})).filter(({row}) => row.kind === kind);
      if (!matches.length) return "";
      return `<details class="impact-group" ${expanded ? "open" : ""}>
        <summary>${title} <span class="count">${matches.length}</span></summary>
        <div class="impact-rows">${matches.map(({row, index}) => `<article class="impact-row">
          <button class="link-button impact-source" data-impact-row="${index}">${escape(row.file)} · L${row.line}</button>
          ${kind === "reference" ? `<code>${escape(row.variables.join(", "))}</code>` : `
            <h3><code>${escape(row.label)}</code></h3>
            <dl><div><dt>${beforeLabel}</dt><dd>${values(row.before)}</dd></div><div><dt>${afterLabel}</dt><dd>${values(row.after)}</dd></div></dl>
            <p class="detail-path">${escape(row.scopes.join("、"))}</p>`}
        </article>`).join("")}</div></details>`;
    }).join("");
    content.innerHTML = `<p class="section-note">${locationCount(data)} 個位置有靜態變化。掃描 ${data.entries} 個 Makefile 入口及 ${data.scripts} 份 Tcl。動態指令與執行結果仍需在 ICC2 確認。</p>
      ${data.changes.length ? "" : '<p class="empty">目前沒有可確認的靜態變化。</p>'}${groups}`;
  }

  function values(items) {
    return items.length ? items.map(item => `<code>${escape(item)}</code>`).join("") : '<span>未觀察到</span>';
  }

  function locationCount(data) {
    return new Set(data.changes.map(row => `${row.file}:${row.line}`)).size;
  }

  function render() {
    launch.hidden = !current.key;
    launch.disabled = !current.key;
    badge.textContent = current.data ? locationCount(current.data) : current.error ? "重試" : "…";
    if (!variable.value) renderReport();
  }

  function comparisonKey() {
    return JSON.stringify([mode.value, variable.value]);
  }

  function renderReport() {
    if (!dialog.open) return;
    const selected = variable.value;
    const name = variable.selectedOptions[0]?.textContent;
    const marginal = selected && mode.value === "marginal";
    const report = selected ? session.reports.get(comparisonKey()) : current;
    const beforeLabel = marginal ? "其餘模擬值" : "原始設定";
    const afterLabel = selected && !marginal ? "單一變數模擬值" : "全部模擬值";
    modeField.hidden = !selected;
    comparison.textContent = !selected ? "原始設定 → 全部模擬值" : marginal
      ? `其餘模擬值 → 加上 ${name}` : `原始設定 → 只套用 ${name}`;
    if (report?.data) {
      list(report.data, beforeLabel, afterLabel);
      if (selected) content.insertAdjacentHTML("afterbegin", '<p class="section-note impact-navigation-note">點擊行號會以目前整組模擬值開啟流程圖。</p>');
    } else if (report?.error) {
      content.innerHTML = `<p class="error" role="alert">${escape(report.error)}</p>`;
    } else content.innerHTML = '<p class="section-note" role="status">正在比較所選設定…</p>';
  }

  const keyFor = overrides => Object.keys(overrides).length ? JSON.stringify(Object.entries(overrides).sort()) : "";
  const fetchReport = payload => requestJson("/api/settings/impact", {method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify(payload)});

  function schedule(overrides, {force = false} = {}) {
    const key = keyFor(overrides);
    if (!force && current.key === key) return;
    if (force && dialog.open) dialog.close();
    clearTimeout(timer);
    current = {key, queued: Boolean(key)};
    render();
    if (key) {
      const values = {...overrides};
      timer = setTimeout(() => refresh(values), 350);
    }
  }

  async function refresh(overrides, retry = false) {
    const key = keyFor(overrides);
    if (current.key === key && !current.queued && (!current.error || !retry)) return;
    clearTimeout(timer);
    const request = {key};
    current = request;
    render();
    if (!key) return;
    try {
      request.data = await fetchReport({overrides});
    } catch (error) {
      request.error = error.message;
    }
    if (current === request) render();
  }

  async function changeComparison() {
    if (!variable.value) { renderReport(); return; }
    const active = session;
    const key = comparisonKey();
    const previous = active.reports.get(key);
    if (previous && !previous.error) { renderReport(); return; }
    const report = {};
    active.reports.set(key, report);
    renderReport();
    try {
      report.data = await fetchReport({overrides: active.overrides, mode: mode.value, setting: variable.value});
    } catch (error) {
      report.error = error.message;
    }
    if (session === active && comparisonKey() === key) renderReport();
  }

  dialog.querySelector(".impact-close").addEventListener("click", () => dialog.close());
  variable.addEventListener("change", changeComparison);
  mode.addEventListener("change", changeComparison);
  content.addEventListener("click", event => {
    const link = event.target.closest("[data-impact-row]");
    if (!link) return;
    const row = rows[Number(link.dataset.impactRow)];
    dialog.close();
    openSource(row);
  });

  function open(overrides, settings) {
    const keys = Object.keys(overrides);
    if (dialog.open || !keys.length) return;
    const options = settings.filter(item => keys.includes(item.key));
    const names = options.map(item => item.name);
    variable.replaceChildren(new Option("全部變更", ""), ...options.map(item => {
      const unique = names.filter(name => name === item.name).length === 1;
      return new Option(unique ? item.name : `${item.name} · ${item.file.split("/").at(-1)}`, item.key);
    }));
    mode.value = "single";
    scope.hidden = keys.length < 2;
    session = {overrides: {...overrides}, reports: new Map()};
    dialog.showModal();
    refresh(overrides, true);
    render();
  }
  return {open, schedule};
}
