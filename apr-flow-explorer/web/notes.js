const imageUrl = id => `/api/notes/image/${id}`;
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function createNoteIndex(requestJson, escape, openLocation) {
  const dialog = document.querySelector("#note-index-dialog");
  const content = document.querySelector("#note-index-content");
  let entries = [];
  let request = 0;

  dialog.querySelector(".note-index-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { if (!dialog.open) request++; });
  content.addEventListener("click", event => {
    const button = event.target.closest("[data-note-index]");
    if (!button) return;
    const note = entries[Number(button.dataset.noteIndex)];
    if (!note?.line) return;
    dialog.close();
    openLocation(note);
  });

  return async () => {
    if (dialog.open) return;
    const id = ++request;
    entries = [];
    content.innerHTML = '<p class="section-note" role="status">正在讀取筆記…</p>';
    dialog.showModal();
    try {
      const data = await requestJson("/api/notes/project");
      if (id !== request || !dialog.open) return;
      entries = data.notes;
      const files = new Map();
      entries.forEach((note, index) => {
        if (!files.has(note.file)) files.set(note.file, []);
        files.get(note.file).push({note, index});
      });
      content.innerHTML = entries.length ? [...files].map(([file, notes]) => `<section class="note-index-group">
        <h3><code>${escape(file)}</code><span class="count">${notes.length}</span></h3>
        ${notes.map(({note, index}) => `<button class="note-index-row" data-note-index="${index}" ${note.line ? "" : "disabled"}>
          ${note.preview_image ? `<img src="${imageUrl(note.preview_image)}" alt="" loading="lazy">` : ""}
          <span class="note-index-copy"><small>${note.line ? `L${note.line}` : "找不到原始位置"}${note.node.startsWith("target:") ? ` · ${escape(note.node.slice(7))}` : ""}${note.image_count ? ` · ${note.image_count} 張圖片` : ""}</small>
          <span>${escape(note.preview || "圖片筆記")}${note.shortened ? "…" : ""}</span></span></button>`).join("")}</section>`).join("")
        : '<p class="empty">這個專案還沒有筆記。</p>';
    } catch (error) {
      if (id === request && dialog.open) content.innerHTML = `<p class="error" role="alert">${escape(error.message)}</p>`;
    }
  };
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({name: file.name, data: reader.result.split(",", 2)[1]});
    reader.onerror = () => reject(new Error(`無法讀取圖片 ${file.name}。`));
    reader.readAsDataURL(file);
  });
}

export function createNoteEditor(requestJson, escape, announce) {
  const dialog = document.querySelector("#notes-dialog");
  const graph = document.querySelector("#graph-content");
  const content = dialog.querySelector(".notes-content");
  const title = dialog.querySelector(".notes-anchor");
  const status = dialog.querySelector(".notes-status");
  const close = dialog.querySelector(".notes-close");
  let page = null;
  let markerRequest = 0;
  let counts = {};
  let anchor = null;
  let entries = [];
  let draft = null;
  let busy = false;

  function paint() {
    for (const button of graph.querySelectorAll(".note-trigger")) {
      const keys = button.dataset.noteMembers?.split(" ") ?? [button.dataset.noteNode];
      const count = keys.reduce((total, key) => total + (counts[key] || 0), 0);
      button.classList.toggle("has-notes", count > 0);
      button.textContent = count ? `筆記 ${count}` : "筆記";
      button.setAttribute("aria-label", count ? `開啟節點筆記，${count} 則` : "新增節點筆記");
    }
  }

  async function setPage(file, reload = false) {
    if (file === page && !reload) { paint(); return; }
    if (file !== page) counts = {};
    page = file;
    paint();
    const request = ++markerRequest;
    if (!file) return;
    try {
      const data = await requestJson(`/api/notes/markers?${new URLSearchParams({file})}`);
      if (request !== markerRequest) return;
      counts = data.counts;
      paint();
    } catch (error) {
      if (request === markerRequest) announce(error.message);
    }
  }

  function message(text = "", error = false) {
    status.textContent = text;
    status.classList.toggle("error", error);
  }

  function clearDraft() {
    for (const item of draft?.images ?? []) {
      if (item.file) URL.revokeObjectURL(item.url);
    }
    draft = null;
  }

  function showList(focus = true) {
    clearDraft();
    content.innerHTML = `<div class="notes-list">${entries.length ? entries.map(note => `
      <article class="note-card">
        ${note.text ? `<p class="note-text">${escape(note.text)}</p>` : ""}
        ${note.images.length ? `<div class="note-images">${note.images.map(image => `<a href="${imageUrl(image.id)}" target="_blank" rel="noopener" title="${escape(image.name)}"><img src="${imageUrl(image.id)}" alt="${escape(image.name)}"></a>`).join("")}</div>` : ""}
        <div class="note-card-actions"><button class="link-button" data-notes-action="edit" data-id="${note.id}">編輯</button><button class="link-button" data-notes-action="delete" data-id="${note.id}">刪除</button></div>
      </article>`).join("") : '<p class="section-note">此節點還沒有筆記。</p>'}</div>
      <button class="button notes-add" data-notes-action="add">新增筆記</button>`;
    if (focus) content.querySelector(".notes-add").focus();
  }

  function showDraft(note) {
    clearDraft();
    draft = {note, text: note?.text ?? "", images: note?.images.map(item => ({...item, url: imageUrl(item.id)})) ?? []};
    content.innerHTML = `<form class="note-form">
      <label for="note-text">筆記文字</label><textarea id="note-text" maxlength="10000" rows="5" placeholder="輸入要記在這個節點上的內容"></textarea>
      <label for="note-files">附加圖片</label><input type="file" id="note-files" accept="image/png,image/jpeg,image/gif,image/webp" multiple>
      <p class="section-note">PNG、JPEG、GIF 或 WebP，每則最多 5 張，每張最多 5 MB。</p>
      <div class="note-attachments"></div><div class="notes-actions">
        <button class="button" type="button" data-notes-action="cancel">取消</button><button class="button notes-save" type="submit">儲存筆記</button>
      </div></form>`;
    showAttachments();
    const textarea = content.querySelector("textarea");
    textarea.value = draft.text;
    textarea.focus();
  }

  function showAttachments() {
    const list = content.querySelector(".note-attachments");
    list.innerHTML = draft.images.map((item, index) => `<div class="note-attachment">
      <img src="${escape(item.url)}" alt=""><span>${escape(item.name)}</span>
      <button class="link-button" type="button" data-notes-action="remove-image" data-index="${index}" aria-label="移除 ${escape(item.name)}">移除</button></div>`).join("");
  }

  function setBusy(value) {
    busy = value;
    close.disabled = value;
    content.querySelectorAll("button, textarea, input").forEach(control => { control.disabled = value; });
  }

  async function open(target, description) {
    if (dialog.open) return;
    anchor = target;
    title.textContent = description;
    content.replaceChildren();
    entries = [];
    message("讀取筆記中…");
    dialog.showModal();
    try {
      const data = await requestJson(`/api/notes?${new URLSearchParams(target)}`);
      if (anchor !== target) return;
      entries = data.notes;
      message();
      if (entries.length) showList();
      else showDraft();
    } catch (error) {
      if (anchor === target) message(error.message, true);
    }
  }

  async function save(note, method) {
    if (busy) return;
    const target = anchor;
    setBusy(true);
    message(method === "DELETE" ? "刪除中…" : "儲存中…");
    try {
      const payload = {...target, id: note?.id, revision: note?.revision};
      if (method !== "DELETE") {
        payload.text = draft.text;
        payload.images = await Promise.all(draft.images.map(item => item.file ? readImage(item.file) : {id: item.id}));
      }
      const data = await requestJson("/api/notes", {method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload)});
      entries = data.notes;
      showList();
      announce(method === "DELETE" ? "已刪除筆記。" : "筆記已儲存。");
      message(method === "DELETE" ? "已刪除筆記。" : "筆記已儲存。");
      setPage(page, true);
    } catch (error) {
      message(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dialog.addEventListener("close", () => { anchor = null; clearDraft(); });
  content.addEventListener("input", event => {
    if (event.target.id === "note-text") draft.text = event.target.value;
  });
  content.addEventListener("change", event => {
    if (event.target.id !== "note-files") return;
    const files = [...event.target.files];
    event.target.value = "";
    if (files.length + draft.images.length > MAX_IMAGES) { message("每則筆記最多附上 5 張圖片。", true); return; }
    if (files.some(file => file.size > MAX_IMAGE_BYTES)) { message("單張圖片最多 5 MB。", true); return; }
    draft.images.push(...files.map(file => ({file, name: file.name, url: URL.createObjectURL(file)})));
    message();
    showAttachments();
  });
  content.addEventListener("submit", event => {
    event.preventDefault();
    if (!draft.text.trim() && !draft.images.length) { message("請輸入文字或附上圖片。", true); return; }
    save(draft.note, "POST");
  });
  content.addEventListener("click", event => {
    const button = event.target.closest("[data-notes-action]");
    if (!button || busy) return;
    const {notesAction, id, index} = button.dataset;
    const note = entries.find(item => item.id === Number(id));
    message();
    switch (notesAction) {
      case "add": showDraft(); break;
      case "edit": showDraft(note); break;
      case "cancel": showList(); break;
      case "delete":
        if (note && window.confirm("刪除這則筆記和附圖？")) save(note, "DELETE");
        break;
      case "remove-image": {
        const [item] = draft.images.splice(Number(index), 1);
        if (item.file) URL.revokeObjectURL(item.url);
        showAttachments();
        break;
      }
    }
  });

  return {setPage, open, firstAnnotated: keys => keys.find(key => counts[key] > 0) ?? keys[0]};
}
