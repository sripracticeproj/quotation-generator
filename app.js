// =========================================================
// TRUCUT QUOTATION ENGINE - app.js
// Reads initial data from master_config.json + IndexedDB + Disk Sync
// =========================================================

let db;
let masterFileHandle = null;
let MASTER_CONFIG = null;
let savedQuotes = [];
let SERVER_MODE = false;

// 1. BOOTSTRAP: Detect Desktop/Flask API -> Fall back to master_config.json + IndexedDB
async function initApp() {
  await openIndexedDB();

  // Check if running inside Desktop App / Flask backend
  try {
    const healthRes = await fetch("/api/health", { cache: "no-store" });
    if (healthRes.ok) {
      const health = await healthRes.json();
      if (health && health.ok) {
        SERVER_MODE = true;
        if (health.trial && health.trial.enabled) {
          const badge = document.getElementById("trialBadge");
          if (badge) {
            const daysLeft = Number(health.trial.daysRemaining || 0);
            const unit = daysLeft === 1 ? "day" : "days";
            badge.textContent = `TRIAL • ${daysLeft} ${unit} left`;
            badge.style.display = "inline-block";
          }
        }
      }
    }
  } catch (err) {
    SERVER_MODE = false;
  }

  if (SERVER_MODE) {
    try {
      const [cfgRes, quotesRes] = await Promise.all([
        fetch("/api/config", { cache: "no-store" }),
        fetch("/api/quotations", { cache: "no-store" })
      ]);
      MASTER_CONFIG = await cfgRes.json();
      savedQuotes = await quotesRes.json();

      // Migrate any previously saved IndexedDB quotes into disk storage on first run
      const localQuotes = await dbGetAll("quotations");
      if (localQuotes.length > 0) {
        const existingKeys = new Set(savedQuotes.map(q => q.quoteNo.trim().toLowerCase()));
        const toMigrate = localQuotes.filter(q => q.quoteNo && !existingKeys.has(q.quoteNo.trim().toLowerCase()));
        if (toMigrate.length > 0) {
          await fetch("/api/quotations/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(toMigrate)
          });
          const refreshed = await fetch("/api/quotations", { cache: "no-store" });
          savedQuotes = await refreshed.json();
        }
      }

      await dbPut("config", { key: "master", data: MASTER_CONFIG });
      setStatus("Auto-save active");
      const linkBtn = document.getElementById("btnLinkJson");
      if (linkBtn) linkBtn.innerText = "Export Backup JSON";
    } catch (err) {
      console.error("Failed loading from local backend:", err);
      SERVER_MODE = false;
    }
  }

  if (!SERVER_MODE) {
    const storedCfg = await dbGet("config", "master");
    if (storedCfg && storedCfg.data && storedCfg.data.items) {
      // Preserve saved customers/items in IndexedDB instead of overwriting on every reload
      MASTER_CONFIG = storedCfg.data;
      setStatus("Storage: Browser IndexedDB (Cached)");
    } else {
      let externalJson = null;
      try {
        const response = await fetch("./master_config.json", { cache: "no-store" });
        if (response.ok) externalJson = await response.json();
      } catch (err) {
        console.warn("Direct fetch skipped (file:// mode or offline). Checking Fallback.");
      }

      if (externalJson && externalJson.items) {
        MASTER_CONFIG = externalJson;
        await dbPut("config", { key: "master", data: MASTER_CONFIG });
        setStatus("Config: Loaded from master_config.json");
      } else {
        MASTER_CONFIG = getEmergencyFallbackConfig();
        await dbPut("config", { key: "master", data: MASTER_CONFIG });
        setStatus("Config: Default Template (Click 'Import JSON')");
      }
    }
    savedQuotes = await dbGetAll("quotations");
  }

  refreshAllViews();
  setNextQuoteNumber();
  initDefaultDates();
  addQuoteRow();
}

function setStatus(msg) {
  const el = document.getElementById("configStatus");
  if (el) el.innerText = msg;
}

// 2. INDEXEDDB HELPERS
function openIndexedDB() {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const timer = setTimeout(done, 1500);
    try {
      const req = indexedDB.open("TruCutEnterpriseDB_v2", 1);
      req.onupgradeneeded = (e) => {
        db = e.target.result;
        if (!db.objectStoreNames.contains("config")) db.createObjectStore("config", { keyPath: "key" });
        if (!db.objectStoreNames.contains("quotations")) db.createObjectStore("quotations", { keyPath: "quoteNo" });
      };
      req.onsuccess = (e) => {
        db = e.target.result;
        clearTimeout(timer);
        done();
      };
      req.onerror = () => {
        clearTimeout(timer);
        done();
      };
      req.onblocked = () => {
        clearTimeout(timer);
        done();
      };
    } catch (err) {
      clearTimeout(timer);
      done();
    }
  });
}

function dbGet(store, key) {
  if (!db) return Promise.resolve(null);
  return new Promise((res) => {
    try {
      const tx = db.transaction(store, "readonly");
      const r = tx.objectStore(store).get(key);
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch (e) { res(null); }
  });
}

function dbPut(store, obj) {
  if (!db) return Promise.resolve();
  return new Promise((res) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).put(obj);
      tx.oncomplete = () => res();
      tx.onerror = () => res();
    } catch (e) { res(); }
  });
}

function dbGetAll(store) {
  if (!db) return Promise.resolve([]);
  return new Promise((res) => {
    try {
      const tx = db.transaction(store, "readonly");
      const r = tx.objectStore(store).getAll();
      r.onsuccess = () => res(r.result || []);
      r.onerror = () => res([]);
    } catch (e) { res([]); }
  });
}

function dbDelete(store, key) {
  if (!db) return Promise.resolve();
  return new Promise((res) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => res();
      tx.onerror = () => res();
    } catch (e) { res(); }
  });
}

// 3. TWO-WAY SYNC WITH master_config.json ON DISK
async function persistMasterConfig() {
  await dbPut("config", { key: "master", data: MASTER_CONFIG });

  if (SERVER_MODE) {
    try {
      const res = await fetch("/api/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(MASTER_CONFIG)
      });
      if (res.ok) {
        setStatus("All changes saved");
        return;
      }
    } catch (err) {
      console.error("Failed writing config to local backend:", err);
    }
  }

  if (masterFileHandle) {
    try {
      const writable = await masterFileHandle.createWritable();
      await writable.write(JSON.stringify(MASTER_CONFIG, null, 2));
      await writable.close();
      setStatus("Config: Synced to master_config.json");
    } catch (err) {
      console.error("Failed writing to disk file:", err);
    }
  }
}

async function applyImportedBackup(parsed, sourceName) {
  if (!parsed || !parsed.items || !parsed.rmRates) {
    showToast("Invalid backup JSON structure.", "error", "Import Failed");
    return;
  }
  const incomingQuotes = Array.isArray(parsed.quotations) ? parsed.quotations : null;
  const cleanCfg = { ...parsed };
  delete cleanCfg.quotations;

  MASTER_CONFIG = cleanCfg;
  await persistMasterConfig();

  if (incomingQuotes && incomingQuotes.length > 0) {
    if (SERVER_MODE) {
      await fetch("/api/quotations/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(incomingQuotes)
      });
      const res = await fetch("/api/quotations", { cache: "no-store" });
      savedQuotes = await res.json();
    } else {
      for (const q of incomingQuotes) {
        if (q && q.quoteNo) await dbPut("quotations", q);
      }
      savedQuotes = await dbGetAll("quotations");
    }
  }

  refreshAllViews();
  showToast("Imported backup from " + (sourceName || "JSON file") + ".", "success", "Backup Restored");
}

async function openMasterConfigFile() {
  if (window.pywebview && window.pywebview.api && window.pywebview.api.open_file) {
    const res = await window.pywebview.api.open_file("JSON Files (*.json)");
    if (!res || res.cancelled) return;
    if (!res.ok) {
      showToast("Could not open file: " + (res.error || "Unknown error"), "error", "Open Failed");
      return;
    }
    try {
      const parsed = JSON.parse(res.content);
      await applyImportedBackup(parsed, res.name);
    } catch (e) {
      showToast("The selected file is not valid JSON.", "error", "Invalid File");
    }
    return;
  }

  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: "Master Config JSON", accept: { "application/json": [".json"] } }]
      });
      masterFileHandle = handle;
      const file = await handle.getFile();
      const parsed = JSON.parse(await file.text());
      await applyImportedBackup(parsed, file.name);
      return;
    } catch (e) {
      return;
    }
  }

  // Fallback for non-Chromium browsers
  const inp = document.createElement("input");
  inp.type = "file";
  inp.accept = ".json";
  inp.onchange = (ev) => {
    const f = ev.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const parsed = JSON.parse(e.target.result);
        await applyImportedBackup(parsed, f.name);
      } catch (err) {
        showToast("The selected file is not valid JSON.", "error", "Invalid File");
      }
    };
    reader.readAsText(f);
  };
  inp.click();
}

async function linkMasterConfigFile() {
  if (SERVER_MODE || (window.pywebview && window.pywebview.api) || !window.showSaveFilePicker) {
    await downloadMasterConfigJSON();
    return;
  }
  try {
    masterFileHandle = await window.showSaveFilePicker({
      suggestedName: "master_config.json",
      types: [{ description: "Master Config JSON", accept: { "application/json": [".json"] } }]
    });
    await persistMasterConfig();
    setStatus("Config: Auto-Synced to master_config.json");
    showToast("Linked to master_config.json. Updates will save to disk.", "success", "File Linked");
  } catch (e) {}
}

async function saveDownloadFile(defaultName, content, mimeType, fileTypeLabel) {
  if (window.pywebview && window.pywebview.api && window.pywebview.api.save_file) {
    const res = await window.pywebview.api.save_file(defaultName, content, fileTypeLabel);
    if (res && res.ok) {
      showToast(res.path, "success", "File Exported", 4500);
    } else if (res && !res.cancelled) {
      showToast("Failed to save file: " + (res.error || "Unknown error"), "error", "Export Failed");
    }
    return;
  }

  if (window.showSaveFilePicker) {
    try {
      const ext = "." + defaultName.split(".").pop();
      const handle = await window.showSaveFilePicker({
        suggestedName: defaultName,
        types: [{ description: fileTypeLabel, accept: { [mimeType.split(";")[0]]: [ext] } }]
      });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      showToast("Saved " + defaultName + ".", "success", "File Exported");
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
  }

  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = defaultName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1000);
}

async function downloadMasterConfigJSON() {
  const backupPayload = {
    ...MASTER_CONFIG,
    quotations: savedQuotes
  };
  const dateTag = new Date().toISOString().split("T")[0];
  await saveDownloadFile(
    `TruQuote_Backup_${dateTag}.json`,
    JSON.stringify(backupPayload, null, 2),
    "application/json",
    "JSON Files (*.json)"
  );
}

// 4. UI REFRESH & NAVIGATION
function refreshAllViews() {
  const custSel = document.getElementById("custSelect");
  if (custSel) {
    custSel.innerHTML = `<option value="">-- Select Saved Customer --</option>` +
      MASTER_CONFIG.customers.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("");
  }

  const crudCoatSel = document.getElementById("crudItemCoat");
  if (crudCoatSel) {
    const prevCoat = crudCoatSel.value;
    const coats = ["Uncoated", ...new Set((MASTER_CONFIG.coatingRates || []).map(c => c.coating))];
    crudCoatSel.innerHTML = coats.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    if (prevCoat && coats.includes(prevCoat)) crudCoatSel.value = prevCoat;
  }

  renderMasterItemsTable();
  renderMasterRmTable();
  renderMasterCoatTable();
  renderMasterCustTable();
  renderHistoryTable();
}

function getNextQuoteNumber() {
  const prefix = (MASTER_CONFIG && MASTER_CONFIG.company && MASTER_CONFIG.company.quotePrefix) || "TPT/2026-27//";
  let maxNum = 77;
  savedQuotes.forEach(q => {
    if (!q.quoteNo) return;
    const match = String(q.quoteNo).trim().match(/(\d+)$/);
    if (match) {
      const n = parseInt(match[1], 10);
      if (!isNaN(n) && n > maxNum) maxNum = n;
    }
  });
  return `${prefix}${String(maxNum + 1).padStart(3, "0")}`;
}

function setNextQuoteNumber() {
  const el = document.getElementById("quoteNo");
  if (el) el.value = getNextQuoteNumber();
}

function switchTab(tabId, btn) {
  document.querySelectorAll(".tab-section").forEach(el => el.classList.remove("active"));
  document.querySelectorAll(".nav-btn").forEach(el => el.classList.remove("active"));
  document.getElementById("tab-" + tabId).classList.add("active");
  btn.classList.add("active");
}

function initDefaultDates() {
  const today = new Date();
  const valid = new Date(today);
  valid.setDate(today.getDate() + 15);
  document.getElementById("quoteDate").value = today.toISOString().split("T")[0];
  document.getElementById("enqDate").value = today.toISOString().split("T")[0];
  document.getElementById("validUntil").value = valid.toISOString().split("T")[0];
}

// 5. MASTER CONFIG CRUD OPERATIONS (ITEMS, RM RATES, COATINGS, CUSTOMERS)
function renderMasterItemsTable() {
  const tbody = document.getElementById("masterItemsBody");
  if (!tbody) return;
  const q = (document.getElementById("searchMasterItem")?.value || "").toLowerCase();
  const rows = MASTER_CONFIG.items.filter(it =>
    it.code.toLowerCase().includes(q) || it.spec.toLowerCase().includes(q) || it.grade.toLowerCase().includes(q)
  );

  tbody.innerHTML = rows.map(it => `
    <tr>
      <td><b>${escapeHtml(it.code)}</b></td>
      <td>${escapeHtml(it.spec)}</td>
      <td>${escapeHtml(it.desc)}</td>
      <td>${escapeHtml(it.hsn)}</td>
      <td>${escapeHtml(it.grade)}</td>
      <td class="num">${it.dia}</td>
      <td class="num">${it.oal}</td>
      <td>${escapeHtml(it.coating)}</td>
      <td class="num">${it.xTimes}</td>
      <td class="num">${it.fixedPrice ? formatINR(it.fixedPrice) : "Auto"}</td>
      <td>
        <button class="btn btn-sm btn-outline" onclick="crudEditItem('${escapeHtml(it.code)}')">Edit</button>
        <button class="btn btn-sm btn-danger" onclick="crudDeleteItem('${escapeHtml(it.code)}')">Del</button>
      </td>
    </tr>
  `).join("");
}

function crudEditItem(code) {
  const it = MASTER_CONFIG.items.find(x => x.code === code);
  if (!it) return;
  document.getElementById("crudItemCode").value = it.code;
  document.getElementById("crudItemSpec").value = it.spec;
  document.getElementById("crudItemDesc").value = it.desc;
  document.getElementById("crudItemHsn").value = it.hsn;
  document.getElementById("crudItemGrade").value = it.grade;
  document.getElementById("crudItemDia").value = it.dia;
  document.getElementById("crudItemOal").value = it.oal;
  document.getElementById("crudItemCoat").value = it.coating;
  document.getElementById("crudItemX").value = it.xTimes;
  document.getElementById("crudItemPrice").value = it.fixedPrice || "";
}

async function crudSaveItem() {
  const code = document.getElementById("crudItemCode").value.trim();
  const spec = document.getElementById("crudItemSpec").value.trim();
  if (!code || !spec) {
    showToast("Item Code and Print Spec are required.", "warning", "Missing Fields");
    return;
  }

  const itemObj = {
    code,
    spec,
    desc: document.getElementById("crudItemDesc").value.trim(),
    hsn: document.getElementById("crudItemHsn").value.trim() || "82075000",
    grade: document.getElementById("crudItemGrade").value.trim() || "YL10.2",
    dia: parseFloat(document.getElementById("crudItemDia").value) || 10.3,
    oal: parseFloat(document.getElementById("crudItemOal").value) || 89,
    coating: document.getElementById("crudItemCoat").value,
    xTimes: parseFloat(document.getElementById("crudItemX").value) || 1.35,
    fixedPrice: parseFloat(document.getElementById("crudItemPrice").value) || 0
  };

  const idx = MASTER_CONFIG.items.findIndex(x => x.code === code);
  if (idx >= 0) MASTER_CONFIG.items[idx] = itemObj;
  else MASTER_CONFIG.items.push(itemObj);
  await persistMasterConfig();
  refreshAllViews();
  showToast("Item '" + code + "' saved.", "success", "Item Saved");
}
async function crudDeleteItem(code) {
  const ok = await showConfirm({
    title: "Delete Item",
    message: `Remove item "${code}" from your catalog?`,
    confirmText: "Delete",
    danger: true
  });
  if (!ok) return;
  MASTER_CONFIG.items = MASTER_CONFIG.items.filter(x => x.code !== code);
  await persistMasterConfig();
  refreshAllViews();
  showToast(`Deleted item "${code}".`, "info", "Item Removed");
}
function renderMasterRmTable() {
  const tbody = document.getElementById("masterRmBody");
  if (!tbody) return;
  tbody.innerHTML = MASTER_CONFIG.rmRates.map(r => `
    <tr>
      <td>${escapeHtml(r.grade)}</td>
      <td class="num">${r.dia}</td>
      <td class="num">${formatINR(r.rate330)}</td>
      <td>
        <button class="btn btn-sm btn-outline" onclick="crudEditRm(${escapeHtml(JSON.stringify(r.id))})">Edit</button>
        <button class="btn btn-sm btn-danger" onclick="crudDeleteRm(${escapeHtml(JSON.stringify(r.id))})">Del</button>
      </td>
    </tr>
  `).join("");
}
function crudEditRm(id) {
  const r = MASTER_CONFIG.rmRates.find(x => x.id === id);
  if (!r) return;
  document.getElementById("crudRmGrade").value = r.grade;
  document.getElementById("crudRmDia").value = r.dia;
  document.getElementById("crudRmRate").value = r.rate330;
}
async function crudSaveRmRate() {
  const grade = document.getElementById("crudRmGrade").value.trim();
  const dia = parseFloat(document.getElementById("crudRmDia").value);
  const rate330 = parseFloat(document.getElementById("crudRmRate").value);
  if (!grade || !dia || !rate330) {
    showToast("Enter Grade, Dia, and 330mm Rate.", "warning", "Missing Fields");
    return;
  }
  const id = `${grade}_${dia}`;
  const idx = MASTER_CONFIG.rmRates.findIndex(x => x.id === id);
  if (idx >= 0) MASTER_CONFIG.rmRates[idx] = { id, grade, dia, rate330 };
  else MASTER_CONFIG.rmRates.push({ id, grade, dia, rate330 });
  await persistMasterConfig();
  refreshAllViews();
  showToast(`Saved RM rate for ${grade} (${dia} mm).`, "success", "RM Rate Saved");
}
async function crudDeleteRm(id) {
  const ok = await showConfirm({
    title: "Delete RM Rate",
    message: `Delete raw material rate "${id}"?`,
    confirmText: "Delete",
    danger: true
  });
  if (!ok) return;
  MASTER_CONFIG.rmRates = MASTER_CONFIG.rmRates.filter(x => x.id !== id);
  await persistMasterConfig();
  refreshAllViews();
  showToast(`Deleted RM rate "${id}".`, "info", "RM Rate Removed");
}
function renderMasterCoatTable() {
  const tbody = document.getElementById("masterCoatBody");
  if (!tbody) return;
  tbody.innerHTML = MASTER_CONFIG.coatingRates.map(c => `
    <tr>
      <td>${escapeHtml(c.coating)}</td>
      <td class="num">${c.dia}</td>
      <td class="num">${formatINR(c.cost)}</td>
      <td>
        <button class="btn btn-sm btn-outline" onclick="crudEditCoat(${escapeHtml(JSON.stringify(c.id))})">Edit</button>
        <button class="btn btn-sm btn-danger" onclick="crudDeleteCoat(${escapeHtml(JSON.stringify(c.id))})">Del</button>
      </td>
    </tr>
  `).join("");
}
function crudEditCoat(id) {
  const c = MASTER_CONFIG.coatingRates.find(x => x.id === id);
  if (!c) return;
  document.getElementById("crudCoatName").value = c.coating;
  document.getElementById("crudCoatDia").value = c.dia;
  document.getElementById("crudCoatCost").value = c.cost;
}
async function crudSaveCoatRate() {
  const coating = document.getElementById("crudCoatName").value.trim();
  const dia = parseFloat(document.getElementById("crudCoatDia").value);
  const cost = parseFloat(document.getElementById("crudCoatCost").value);
  if (!coating || !dia || isNaN(cost)) {
    showToast("Enter Coating, Dia, and Cost.", "warning", "Missing Fields");
    return;
  }
  const id = `${coating}_${dia}`;
  const idx = MASTER_CONFIG.coatingRates.findIndex(x => x.id === id);
  if (idx >= 0) MASTER_CONFIG.coatingRates[idx] = { id, coating, dia, cost };
  else MASTER_CONFIG.coatingRates.push({ id, coating, dia, cost });
  await persistMasterConfig();
  refreshAllViews();
  showToast(`Saved coating rate for ${coating} (${dia} mm).`, "success", "Coating Rate Saved");
}
async function crudDeleteCoat(id) {
  const ok = await showConfirm({
    title: "Delete Coating Rate",
    message: `Delete coating rate "${id}"?`,
    confirmText: "Delete",
    danger: true
  });
  if (!ok) return;
  MASTER_CONFIG.coatingRates = MASTER_CONFIG.coatingRates.filter(x => x.id !== id);
  await persistMasterConfig();
  refreshAllViews();
  showToast(`Deleted coating rate "${id}".`, "info", "Coating Removed");
}
function renderMasterCustTable() {
  const tbody = document.getElementById("masterCustBody");
  if (!tbody) return;
  tbody.innerHTML = MASTER_CONFIG.customers.map(c => `
    <tr>
      <td><b>${escapeHtml(c.name)}</b></td>
      <td>${escapeHtml(c.contact || "")}</td>
      <td>${escapeHtml((c.address || "").replace(/\n/g, ", "))}</td>
      <td>${escapeHtml(c.phone || "")}</td>
      <td>${escapeHtml(c.gstin || "")}</td>
      <td>
        <button class="btn btn-sm btn-outline" onclick="crudEditCust(${escapeHtml(JSON.stringify(c.name))})">Edit</button>
        <button class="btn btn-sm btn-danger" onclick="crudDeleteCust(${escapeHtml(JSON.stringify(c.name))})">Del</button>
      </td>
    </tr>
  `).join("");
}
function crudEditCust(name) {
const c = MASTER_CONFIG.customers.find(x => x.name === name);
if (!c) return;
document.getElementById("crudCustName").value = c.name;
document.getElementById("crudCustContact").value = c.contact || "";
document.getElementById("crudCustAddress").value = c.address || "";
document.getElementById("crudCustPhone").value = c.phone || "";
document.getElementById("crudCustGstin").value = c.gstin || "";
}
async function crudSaveCustomer() {
  const name = document.getElementById("crudCustName").value.trim();
  if (!name) {
    showToast("Customer Name is required.", "warning", "Missing Name");
    return;
  }
  const custObj = {
    name,
    contact: document.getElementById("crudCustContact").value.trim(),
    address: document.getElementById("crudCustAddress").value.trim(),
    phone: document.getElementById("crudCustPhone").value.trim(),
    gstin: document.getElementById("crudCustGstin").value.trim()
  };
  const idx = MASTER_CONFIG.customers.findIndex(x => x.name.trim().toLowerCase() === name.toLowerCase());
  if (idx >= 0) MASTER_CONFIG.customers[idx] = custObj;
  else MASTER_CONFIG.customers.push(custObj);
  await persistMasterConfig();
  refreshAllViews();
  showToast(`Customer "${name}" saved.`, "success", "Customer Saved");
}
async function crudDeleteCust(name) {
  const ok = await showConfirm({
    title: "Delete Customer",
    message: `Remove customer "${name}" from saved customers?`,
    confirmText: "Delete",
    danger: true
  });
  if (!ok) return;
  MASTER_CONFIG.customers = MASTER_CONFIG.customers.filter(x => x.name !== name);
  await persistMasterConfig();
  refreshAllViews();
  showToast(`Deleted customer "${name}".`, "info", "Customer Removed");
}
// 6. QUOTE BUILDER & LIVE TRUCUT COSTING ENGINE
function onSelectCustomer() {
const val = document.getElementById("custSelect").value;
const c = MASTER_CONFIG.customers.find(x => x.name === val);
if (!c) return;
document.getElementById("custName").value = c.name || "";
document.getElementById("custContact").value = c.contact || "";
document.getElementById("custAddress").value = c.address || "";
document.getElementById("custPhone").value = c.phone || "";
document.getElementById("custGstin").value = c.gstin || "";
}
function addQuoteRow(prefill = null) {
  const tbody = document.getElementById("quoteItemsBody");
  if (!tbody) return;
  const idx = tbody.children.length + 1;
  const tr = document.createElement("tr");
  const itemOpts = `<option value="">-- Custom / Select --</option>` +
    MASTER_CONFIG.items.map(i => `<option value="${escapeHtml(i.code)}" ${prefill && prefill.code === i.code ? "selected" : ""}>${escapeHtml(i.code)} - ${escapeHtml(i.spec)}</option>`).join("");
  const grades = [...new Set(MASTER_CONFIG.rmRates.map(r => r.grade))];
  const gradeOpts = `<option value="" ${!prefill || !prefill.grade ? "selected" : ""}>--</option>` +
    grades.map(g => `<option value="${escapeHtml(g)}" ${prefill && prefill.grade === g ? "selected" : ""}>${escapeHtml(g)}</option>`).join("");
  const coats = ["Uncoated", ...new Set(MASTER_CONFIG.coatingRates.map(c => c.coating))];
  const coatOpts = coats.map(c => `<option value="${escapeHtml(c)}" ${prefill && prefill.coating === c ? "selected" : ""}>${escapeHtml(c)}</option>`).join("");
  tr.innerHTML = `
    <td class="row-sl">${idx}</td>
    <td><select class="f-code" onchange="onSelectQuoteItem(this)">${itemOpts}</select></td>
    <td><input class="f-spec" placeholder="Size & Spec" value="${prefill ? escapeHtml(prefill.spec) : ""}"></td>
    <td><input class="f-desc" placeholder="Description" value="${prefill ? escapeHtml(prefill.desc) : ""}"></td>
    <td><input class="f-hsn" placeholder="82075000" value="${prefill ? escapeHtml(prefill.hsn) : ""}"></td>
    <td><select class="f-grade" onchange="recalcQuoteRow(this)">${gradeOpts}</select></td>
    <td><input type="number" step="0.1" class="f-dia num" placeholder="Dia" value="${prefill ? prefill.dia : ""}" oninput="recalcQuoteRow(this)"></td>
    <td><input type="number" step="1" class="f-oal num" placeholder="OAL" value="${prefill ? prefill.oal : ""}" oninput="recalcQuoteRow(this)"></td>
    <td><select class="f-coat" onchange="recalcQuoteRow(this)">${coatOpts}</select></td>
    <td><input type="number" step="0.05" class="f-xtime num" placeholder="1.35" value="${prefill ? prefill.xTimes : ""}" oninput="recalcQuoteRow(this)"></td>
    <td><input type="number" class="f-calc num" readonly value="${prefill ? prefill.unitPrice : 0}"></td>
    <td><input type="number" min="1" class="f-qty num" value="${prefill ? prefill.qty : 1}" oninput="recalcQuoteRow(this, true)"></td>
    <td><input type="number" step="0.01" class="f-unit num" value="${prefill ? prefill.unitPrice : 0}" oninput="syncQuoteDisc(this)"></td>
    <td><input type="number" step="0.01" class="f-disc num" value="${prefill ? prefill.discPrice : 0}" oninput="recalcQuoteGrand()"></td>
    <td><input type="text" class="f-total num" readonly value="0.00"></td>
    <td><button type="button" class="btn btn-sm btn-danger" onclick="removeQuoteRow(this)">X</button></td>
  `;
  tbody.appendChild(tr);
  recalcQuoteGrand();
}
function onSelectQuoteItem(sel) {
  const tr = sel.closest("tr");
  const item = MASTER_CONFIG.items.find(x => x.code === sel.value);
  if (!item) {
    tr.querySelector(".f-spec").value = "";
    tr.querySelector(".f-desc").value = "";
    tr.querySelector(".f-hsn").value = "";
    tr.querySelector(".f-grade").value = "";
    tr.querySelector(".f-dia").value = "";
    tr.querySelector(".f-oal").value = "";
    tr.querySelector(".f-coat").value = "Uncoated";
    tr.querySelector(".f-xtime").value = "";
    tr.querySelector(".f-calc").value = 0;
    tr.querySelector(".f-unit").value = 0;
    tr.querySelector(".f-disc").value = 0;
    recalcQuoteGrand();
    return;
  }
  tr.querySelector(".f-spec").value = item.spec;
  tr.querySelector(".f-desc").value = item.desc;
  tr.querySelector(".f-hsn").value = item.hsn;
  tr.querySelector(".f-grade").value = item.grade;
  tr.querySelector(".f-dia").value = item.dia;
  tr.querySelector(".f-oal").value = item.oal;
  tr.querySelector(".f-coat").value = item.coating;
  tr.querySelector(".f-xtime").value = item.xTimes;
  recalcQuoteRow(sel);
  if (item.fixedPrice && item.fixedPrice > 0) {
    tr.querySelector(".f-unit").value = item.fixedPrice;
    tr.querySelector(".f-disc").value = item.fixedPrice;
  }
  recalcQuoteGrand();
}
function recalcQuoteRow(el, qtyOnly = false) {
  const tr = el.closest("tr");
  if (!qtyOnly) {
    const grade = tr.querySelector(".f-grade").value;
    const dia = parseFloat(tr.querySelector(".f-dia").value) || 0;
    const oal = parseFloat(tr.querySelector(".f-oal").value) || 0;
    const coat = tr.querySelector(".f-coat").value;
    const xTimes = parseFloat(tr.querySelector(".f-xtime").value) || 1;
    let calcRate = 0;
    if (grade && dia > 0 && oal > 0) {
      const ratio = Math.max(1, Math.floor(330 / oal));
      const rmObj = MASTER_CONFIG.rmRates.find(r => r.grade === grade && Number(r.dia) === dia);
      const rate330 = rmObj ? Number(rmObj.rate330) : 0;
      const rmEach = Math.round(rate330 / ratio);
      let coatCost = 0;
      if (coat !== "Uncoated") {
        const cObj = MASTER_CONFIG.coatingRates.find(c => c.coating === coat && Number(c.dia) === dia);
        coatCost = cObj ? Number(cObj.cost) : 0;
      }
      const rmPlusC = rmEach + coatCost;
      const processCost = Math.round(rmPlusC * (xTimes - 1));
      calcRate = rmPlusC + processCost;
    }
    tr.querySelector(".f-calc").value = calcRate;
    tr.querySelector(".f-unit").value = calcRate;
    tr.querySelector(".f-disc").value = calcRate;
  }
  recalcQuoteGrand();
}
function syncQuoteDisc(el) {
const tr = el.closest("tr");
tr.querySelector(".f-disc").value = tr.querySelector(".f-unit").value;
recalcQuoteGrand();
}
function removeQuoteRow(btn) {
btn.closest("tr").remove();
document.querySelectorAll("#quoteItemsBody tr").forEach((tr, i) => tr.querySelector(".row-sl").innerText = i + 1);
recalcQuoteGrand();
}
function recalcQuoteGrand() {
let grand = 0;
document.querySelectorAll("#quoteItemsBody tr").forEach(tr => {
const qty = parseFloat(tr.querySelector(".f-qty").value) || 0;
const disc = parseFloat(tr.querySelector(".f-disc").value) || 0;
const tot = qty * disc;
tr.querySelector(".f-total").value = formatINR(tot);
grand += tot;
});
document.getElementById("grandTotalPreview").innerText = "Rs. " + formatINR(grand);
document.getElementById("wordsPreview").innerText = numberToIndianWords(Math.round(grand)) + " Only";
}
// 7. SAVE QUOTATION, ARCHIVE & EXACT PRINT
async function saveQuote(triggerPrint) {
  const quoteNo = document.getElementById("quoteNo").value.trim();
  const custName = document.getElementById("custName").value.trim();
  if (!quoteNo || !custName) {
    showToast("Quotation Number and Customer Name are required.", "warning", "Missing Details");
    return;
  }
  const items = [];
  document.querySelectorAll("#quoteItemsBody tr").forEach(tr => {
    items.push({
      code: tr.querySelector(".f-code").value,
      spec: tr.querySelector(".f-spec").value,
      desc: tr.querySelector(".f-desc").value,
      hsn: tr.querySelector(".f-hsn").value,
      grade: tr.querySelector(".f-grade").value,
      dia: parseFloat(tr.querySelector(".f-dia").value) || 0,
      oal: parseFloat(tr.querySelector(".f-oal").value) || 0,
      coating: tr.querySelector(".f-coat").value,
      xTimes: parseFloat(tr.querySelector(".f-xtime").value) || 1,
      qty: parseFloat(tr.querySelector(".f-qty").value) || 0,
      unitPrice: parseFloat(tr.querySelector(".f-unit").value) || 0,
      discPrice: parseFloat(tr.querySelector(".f-disc").value) || 0
    });
  });
  if (items.length === 0) {
    showToast("Add at least one item row.", "warning", "No Line Items");
    return;
  }
const customerObj = {
name: custName,
contact: document.getElementById("custContact").value.trim(),
address: document.getElementById("custAddress").value.trim(),
phone: document.getElementById("custPhone").value.trim(),
gstin: document.getElementById("custGstin").value.trim()
};
const cIdx = MASTER_CONFIG.customers.findIndex(
  c => c.name.trim().toLowerCase() === custName.toLowerCase()
);
if (cIdx >= 0) MASTER_CONFIG.customers[cIdx] = customerObj;
else MASTER_CONFIG.customers.push(customerObj);
await persistMasterConfig();
const totalAmount = items.reduce((sum, it) => sum + (it.qty * it.discPrice), 0);
const quoteObj = {
quoteNo,
quoteDate: document.getElementById("quoteDate").value,
validUntil: document.getElementById("validUntil").value,
enqRef: document.getElementById("enqRef").value,
enqDate: document.getElementById("enqDate").value,
dispatchMode: document.getElementById("dispatchMode").value,
paymentTerms: document.getElementById("paymentTerms").value,
deliveryPeriod: document.getElementById("deliveryPeriod").value,
customer: customerObj,
items,
totalAmount,
updatedAt: new Date().toISOString()
};
if (SERVER_MODE) {
  const res = await fetch("/api/quotations", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(quoteObj)
  });
  savedQuotes = await res.json();
} else {
  await dbPut("quotations", quoteObj);
  savedQuotes = await dbGetAll("quotations");
}
await dbPut("quotations", quoteObj);
refreshAllViews();
  if (triggerPrint) {
    showToast(`Quotation ${quoteNo} saved.`, "success", "Opening Print View");
    printQuoteObject(quoteObj);
  } else {
    showToast(`Quotation ${quoteNo} saved.`, "success", "Quotation Saved");
  }
}
function renderHistoryTable() {
  const tbody = document.getElementById("historyBody");
  if (!tbody) return;
  const q = (document.getElementById("searchQuote")?.value || "").toLowerCase();
  const filtered = [...savedQuotes]
    .reverse()
    .filter(x =>
      x.quoteNo.toLowerCase().includes(q) || (x.customer?.name || "").toLowerCase().includes(q)
    );
  tbody.innerHTML = filtered.map(x => `
    <tr>
      <td><b>${escapeHtml(x.quoteNo)}</b></td>
      <td>${formatDateDDMMYYYY(x.quoteDate, "-")}</td>
      <td>${escapeHtml(x.customer?.name || "")}</td>
      <td class="num">${(x.items || []).length} item(s)</td>
      <td class="num">${formatINR(x.totalAmount)}</td>
      <td>
        <button class="btn btn-sm btn-outline" onclick="editSavedQuote(${escapeHtml(JSON.stringify(x.quoteNo))})">Edit</button>
        <button class="btn btn-sm btn-primary" onclick="reprintQuote(${escapeHtml(JSON.stringify(x.quoteNo))})">Print</button>
        <button class="btn btn-sm btn-danger" onclick="deleteSavedQuote(${escapeHtml(JSON.stringify(x.quoteNo))})">Del</button>
      </td>
    </tr>
  `).join("") || `<tr><td colspan="6" style="text-align:center; color:#64748b;">No saved quotations yet.</td></tr>`;
}
async function deleteSavedQuote(quoteNo) {
  const ok = await showConfirm({
    title: "Delete Quotation",
    message: `Are you sure you want to delete quotation "${quoteNo}"?`,
    confirmText: "Delete",
    danger: true
  });
  if (!ok) return;
  if (SERVER_MODE) {
    const res = await fetch("/api/quotations?quoteNo=" + encodeURIComponent(quoteNo), { method: "DELETE" });
    savedQuotes = await res.json();
  } else {
    savedQuotes = savedQuotes.filter(x => x.quoteNo !== quoteNo);
  }
  await dbDelete("quotations", quoteNo);
  refreshAllViews();
  showToast(`Deleted quotation ${quoteNo}.`, "info", "Quotation Deleted");
}
async function removeDuplicateQuotes() {
  const seenContent = new Set();
  const toDelete = [];
  for (const q of savedQuotes) {
    const sig = JSON.stringify({
      customer: (q.customer?.name || "").trim().toLowerCase(),
      quoteDate: q.quoteDate,
      totalAmount: Number(q.totalAmount || 0),
      items: (q.items || []).map(it => ({ spec: it.spec, qty: it.qty, discPrice: it.discPrice }))
    });
    if (seenContent.has(sig)) toDelete.push(q.quoteNo);
    else seenContent.add(sig);
  }
  if (toDelete.length === 0) {
    showToast("No duplicate quotations found.", "info", "All Clean");
    return;
  }
  const ok = await showConfirm({
    title: "Remove Duplicate Quotations",
    message: `Found ${toDelete.length} duplicate quotation(s):\n${toDelete.join(", ")}\n\nRemove duplicates and keep the original?`,
    confirmText: "Remove Duplicates",
    danger: true
  });
  if (!ok) return;
  for (const qNo of toDelete) {
    if (SERVER_MODE) {
      await fetch("/api/quotations?quoteNo=" + encodeURIComponent(qNo), { method: "DELETE" });
    }
    await dbDelete("quotations", qNo);
  }
  if (SERVER_MODE) {
    const res = await fetch("/api/quotations", { cache: "no-store" });
    savedQuotes = await res.json();
  } else {
    savedQuotes = await dbGetAll("quotations");
  }
  refreshAllViews();
  showToast(`Removed ${toDelete.length} duplicate quotation(s).`, "success", "Duplicates Cleaned");
}
function reprintQuote(quoteNo) {
const q = savedQuotes.find(x => x.quoteNo === quoteNo);
if (q) printQuoteObject(q);
}
function editSavedQuote(quoteNo) {
const q = savedQuotes.find(x => x.quoteNo === quoteNo);
if (!q) return;
document.getElementById("quoteNo").value = q.quoteNo;
document.getElementById("quoteDate").value = q.quoteDate;
document.getElementById("validUntil").value = q.validUntil;
document.getElementById("enqRef").value = q.enqRef;
document.getElementById("enqDate").value = q.enqDate;
document.getElementById("dispatchMode").value = q.dispatchMode;
document.getElementById("paymentTerms").value = q.paymentTerms;
document.getElementById("deliveryPeriod").value = q.deliveryPeriod;
document.getElementById("custName").value = q.customer.name;
document.getElementById("custContact").value = q.customer.contact;
document.getElementById("custAddress").value = q.customer.address;
document.getElementById("custPhone").value = q.customer.phone;
document.getElementById("custGstin").value = q.customer.gstin;
document.getElementById("quoteItemsBody").innerHTML = "";
q.items.forEach(it => addQuoteRow(it));
switchTab("builder", document.querySelector(".nav-btn"));
}
function resetQuoteForm() {
document.getElementById("custSelect").value = "";
document.getElementById("custName").value = "";
document.getElementById("custContact").value = "";
document.getElementById("custAddress").value = "";
document.getElementById("custPhone").value = "";
document.getElementById("custGstin").value = "";
document.getElementById("quoteItemsBody").innerHTML = "";
setNextQuoteNumber();
initDefaultDates();
addQuoteRow();
recalcQuoteGrand();
}
function printQuoteObject(q) {
document.getElementById("pCompName").innerText = MASTER_CONFIG.company.name;
document.getElementById("pCompAddr").innerText = MASTER_CONFIG.company.address;
document.getElementById("pCompContact").innerText = MASTER_CONFIG.company.contact;
document.getElementById("pCustName").innerText = q.customer.name;
document.getElementById("pCustContact").innerText = q.customer.contact ? "Contact: " + q.customer.contact : "";
document.getElementById("pCustAddress").innerText = q.customer.address || "";
document.getElementById("pCustPhone").innerText = q.customer.phone ? "PHONE: " + q.customer.phone : "";
document.getElementById("pCustGstin").innerText = q.customer.gstin ? "GSTIN: " + q.customer.gstin : "";
document.getElementById("pQuoteNo").innerText = q.quoteNo;
document.getElementById("pQuoteDate").innerText = formatDateDDMMYYYY(q.quoteDate, "-");
document.getElementById("pValidUntil").innerText = formatDateDDMMYYYY(q.validUntil, "-");
document.getElementById("pEnqRef").innerText = q.enqRef;
document.getElementById("pEnqDate").innerText = formatDateDDMMYYYY(q.enqDate, ".");
document.getElementById("pDispatch").innerText = q.dispatchMode;
document.getElementById("pPayment").innerText = q.paymentTerms;
document.getElementById("pDelivery").innerText = q.deliveryPeriod;
  document.getElementById("pItemsBody").innerHTML = q.items.map((it, idx) => `
    <tr>
      <td style="text-align:center;">${idx + 1}</td>
      <td><b>${escapeHtml(it.spec)}</b><br>${escapeHtml(it.desc)}</td>
      <td style="text-align:center;">${escapeHtml(it.hsn)}</td>
      <td class="num">${it.qty}</td>
      <td class="num">${formatINR(it.unitPrice)}</td>
      <td class="num">${formatINR(it.discPrice)}</td>
      <td class="num">${formatINR(it.qty * it.discPrice)}</td>
    </tr>
  `).join("");
  document.getElementById("pProductTotal").innerText = "Rs. " + formatINR(q.totalAmount);
  document.getElementById("pGrandTotal").innerText = "Rs. " + formatINR(q.totalAmount);
  document.getElementById("pAmountWords").innerText = numberToIndianWords(Math.round(q.totalAmount)) + " Only";

  const originalTitle = "TruQuote";
  const safeQuoteNo = String(q.quoteNo || "Quotation")
    .trim()
    .replace(/[/\\?%*:|"<>]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  document.title = safeQuoteNo || "Quotation";

  const restoreTitle = () => {
    document.title = originalTitle;
    window.removeEventListener("afterprint", restoreTitle);
    window.removeEventListener("focus", restoreTitle);
  };
  window.addEventListener("afterprint", restoreTitle);

  setTimeout(() => {
    window.print();
    window.addEventListener("focus", restoreTitle, { once: true });
  }, 150);
}
function csvCell(val) {
  return `"${String(val ?? "").replace(/"/g, '""')}"`;
}
async function exportQuotesCSV() {
  if (!savedQuotes || savedQuotes.length === 0) {
    showToast("No saved quotations to export yet.", "info", "Nothing to Export");
    return;
  }
  let csv = "Quotation No,Quote Date,Customer Name,Item Code,Spec,HSN,Qty,Unit Price,Discounted Price,Line Total\n";
  savedQuotes.forEach(q => {
    (q.items || []).forEach(it => {
      const row = [
        csvCell(q.quoteNo),
        csvCell(q.quoteDate),
        csvCell(q.customer?.name || ""),
        csvCell(it.code),
        csvCell(it.spec),
        csvCell(it.hsn),
        it.qty,
        it.unitPrice,
        it.discPrice,
        (Number(it.qty) || 0) * (Number(it.discPrice) || 0)
      ];
      csv += row.join(",") + "\n";
    });
  });
  const dateTag = new Date().toISOString().split("T")[0];
  await saveDownloadFile(
    `TruQuote_Quotations_${dateTag}.csv`,
    csv,
    "text/csv;charset=utf-8;",
    "CSV Files (*.csv)"
  );
}
// 8. RICH UI TOASTS, CONFIRM MODAL & UTILITIES
function showToast(message, type = "info", title = "", duration = 3500) {
  const container = document.getElementById("toastContainer");
  if (!container) return;

  const icons = { success: "✓", error: "✕", warning: "!", info: "i" };
  const defaultTitles = { success: "Success", error: "Error", warning: "Attention", info: "Notice" };
  const toast = document.createElement("div");
  toast.className = `ui-toast toast-${type}`;
  toast.innerHTML = `
    <div class="ui-toast-icon">${icons[type] || "i"}</div>
    <div class="ui-toast-body">
      <div class="ui-toast-title">${escapeHtml(title || defaultTitles[type] || "Notice")}</div>
      <div class="ui-toast-msg">${escapeHtml(message)}</div>
    </div>
    <button type="button" class="ui-toast-close" aria-label="Close">&times;</button>
    <div class="ui-toast-bar" style="animation-duration:${duration}ms;"></div>
  `;

  const closeToast = () => {
    if (toast.classList.contains("toast-hide")) return;
    toast.classList.add("toast-hide");
    setTimeout(() => toast.remove(), 200);
  };

  toast.querySelector(".ui-toast-close").onclick = closeToast;
  container.appendChild(toast);
  if (duration > 0) setTimeout(closeToast, duration);
}

function showConfirm({ title = "Confirm Action", message = "", confirmText = "Confirm", cancelText = "Cancel", danger = false } = {}) {
  return new Promise((resolve) => {
    const overlay = document.getElementById("confirmOverlay");
    const badgeEl = document.getElementById("confirmBadge");
    const titleEl = document.getElementById("confirmTitle");
    const msgEl = document.getElementById("confirmMessage");
    const okBtn = document.getElementById("confirmOkBtn");
    const cancelBtn = document.getElementById("confirmCancelBtn");

    if (!overlay || !okBtn || !cancelBtn) {
      resolve(window.confirm(message));
      return;
    }

    titleEl.textContent = title;
    msgEl.textContent = message;
    okBtn.textContent = confirmText;
    cancelBtn.textContent = cancelText;
    okBtn.className = `btn ${danger ? "btn-danger" : "btn-primary"}`;
    badgeEl.className = `ui-modal-badge ${danger ? "" : "is-info"}`;
    badgeEl.textContent = danger ? "!" : "?";

    overlay.hidden = false;
    setTimeout(() => okBtn.focus(), 10);

    const finish = (result) => {
      overlay.hidden = true;
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      overlay.onclick = null;
      document.removeEventListener("keydown", onKey);
      resolve(result);
    };

    const onKey = (e) => {
      if (e.key === "Escape") finish(false);
    };

    okBtn.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    overlay.onclick = (e) => {
      if (e.target === overlay) finish(false);
    };
    document.addEventListener("keydown", onKey);
  });
}

function formatINR(num) {
  return Number(num || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function formatDateDDMMYYYY(iso, sep) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}${sep}${m}${sep}${y}`;
}
function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function numberToIndianWords(num) {
if (num === 0) return "Zero";
const a = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
"Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const b = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const two = (n) => n < 20 ? a[n] : b[Math.floor(n / 10)] + (n % 10 ? "-" + a[n % 10] : "");
const three = (n) => (n >= 100 ? a[Math.floor(n / 100)] + " Hundred " : "") + two(n % 100);
let str = "";
if (Math.floor(num / 10000000) > 0) { str += two(Math.floor(num / 10000000)) + " Crore "; num %= 10000000; }
if (Math.floor(num / 100000) > 0) { str += two(Math.floor(num / 100000)) + " Lakh "; num %= 100000; }
if (Math.floor(num / 1000) > 0) { str += two(Math.floor(num / 1000)) + " Thousand "; num %= 1000; }
if (num > 0) str += three(num);
return str.trim();
}
function getEmergencyFallbackConfig() {
return {
company: {
name: "TruCut Precision Tools Pvt Ltd.,",
address: "DP-19, Sidco Industrial Estate, Katoor,Thirumullaivoyal,Chennai - 600 062. India.",
contact: "Phone:7397723119,7397771855. Email: sales@trucut-tool.com",
quotePrefix: "TPT/2026-27//"
},
customers: [
{ name: "NARSINGH ENTERPRISES", contact: "Mr. MUKESH", address: "MISHRI BHAWAN, MEHTAB SINGH KA NOHRA,\nALWAR-301 001\nRAJASTHAN", phone: "919928028009", gstin: "33AAECT5544K1Z6" }
],
items: [
{ code: "230-1020", spec: "10.24389*10.2SH[230-1020]", desc: "Solid Carbide Drill", hsn: "82075000", grade: "YL10.2", dia: 10.3, oal: 89, coating: "Uncoated", xTimes: 1.9, fixedPrice: 4631 }
],
rmRates: [
{ id: "YL10.2_10.3", grade: "YL10.2", dia: 10.3, rate330: 7300 }
],
coatingRates: [
{ id: "Alcrona_8.3", coating: "Alcrona", dia: 8.3, cost: 83 }
]
};
}
window.addEventListener("keydown", (e) => {
  if (e.key === "F11" && window.pywebview && window.pywebview.api && window.pywebview.api.toggle_fullscreen) {
    e.preventDefault();
    window.pywebview.api.toggle_fullscreen();
  }
});
window.onload = initApp;