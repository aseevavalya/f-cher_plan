(() => {
  const byId = id => document.getElementById(id);
  const panel = byId("cloudPanel");
  const status = byId("cloudStatus");
  const login = byId("cloudLogin");
  const retry = byId("cloudRetry");
  const logout = byId("cloudLogout");
  const useRemote = byId("cloudUseRemote");
  const useLocal = byId("cloudUseLocal");
  const file = byId("planFile");
  const config = window.planCloudConfig;

  function validSnapshot(snapshot) {
    const isObject = value => value && typeof value === "object" && !Array.isArray(value);
    const isId = value => typeof value === "string" && /^(module-\d+|custom-[\da-f-]+)$/i.test(value);
    const isSemester = value => Number.isSafeInteger(value) && value >= 0 &&
      value < semesters.length + snapshot.extraSemesterCount;
    const isModule = (value, id) => Array.isArray(value) && value.length === 4 &&
      typeof value[0] === "string" && Number.isFinite(value[1]) && value[1] >= 0 &&
      typeof value[2] === "string" && value[3] === id;
    const validMap = (value, check) => isObject(value) &&
      Object.entries(value).every(([id, entry]) => isId(id) && check(entry, id));
    if (!snapshot || !Number.isSafeInteger(snapshot.extraSemesterCount) ||
        snapshot.extraSemesterCount < 0 || snapshot.extraSemesterCount > 1000) return false;
    const changes = snapshot.moduleChanges;
    return validMap(snapshot.saved, value => ["done", "progress", "notstarted"].includes(value)) &&
      validMap(snapshot.moves, isSemester) && isObject(changes) &&
      validMap(changes.edited, isModule) && validMap(changes.origins ?? {}, isSemester) &&
      Array.isArray(changes.deleted) && changes.deleted.every(isId) &&
      Array.isArray(changes.added) && changes.added.every(item =>
        item && isId(item.id) && isSemester(item.origin) && isModule(item.module, item.id));
  }

  byId("planExport").onclick = () => {
    const blob = new Blob([JSON.stringify(planSnapshot(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "studienplan.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  byId("planImport").onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files[0];
    file.value = "";
    if (!selected) return;
    try {
      const snapshot = JSON.parse(await selected.text());
      if (!validSnapshot(snapshot)) throw new Error("Invalid plan");
      if (confirm("Заменить план на этом устройстве данными из файла?")) {
        replacePlan(snapshot);
        window.requestPlanSync?.();
      }
    } catch {
      alert("Не удалось прочитать резервную копию учебного плана.");
    }
  };

  if (!config?.url || !config.publishableKey) return;

  // Postgres JSONB can reorder object keys. Compare normalized snapshots.
  function snapshotJson(snapshot) {
    return JSON.stringify(snapshot, (_, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
  }

  function hasLocalChanges() {
    const { saved, moves, extraSemesterCount, moduleChanges } = planSnapshot();
    return extraSemesterCount > 0 || [saved, moves, ...Object.values(moduleChanges)]
      .some(value => Object.keys(value).length > 0);
  }

  const baseKey = `studienplan-cloud-base:${config.url}`;
  let client;
  let account = null;
  let running = false;
  let queued = false;
  let conflict = null;

  function showConflict(remote) {
    conflict = remote;
    useRemote.hidden = useLocal.hidden = !remote;
    if (!remote) return;
    panel.open = true;
    status.textContent = "Облачная версия и версия этого устройства различаются. Выбери, какую сохранить.";
  }

  async function sync(choice) {
    if (!account || (conflict && !choice)) return;
    if (running) {
      if (!choice) queued = true;
      return;
    }
    const userId = account.id;
    const expected = conflict?.revision;
    running = retry.disabled = useLocal.disabled = useRemote.disabled = logout.disabled = true;
    try {
      const base = JSON.parse(localStorage.getItem(baseKey) || "null");
      if (base && base.userId !== userId) {
        status.textContent = "Этот браузер уже связан с другим аккаунтом. Войди в прежний аккаунт или используй другой профиль браузера.";
        return;
      }
      const { data: remote, error } = await client.from("studienplan")
        .select("revision,snapshot").eq("user_id", userId).maybeSingle();
      if (error) throw error;
      if (account?.id !== userId) return;
      if (remote && !validSnapshot(remote.snapshot)) throw new Error("Invalid cloud snapshot");

      const local = planSnapshot();
      const localJson = snapshotJson(local);
      const remoteJson = remote && snapshotJson(remote.snapshot);
      const sameAccount = base?.userId === userId;
      const localChanged = sameAccount ? base.snapshot !== localJson : hasLocalChanges();
      if (remote && remoteJson !== localJson) {
        if (choice && expected !== remote.revision) return showConflict(remote);
        if (!choice && localChanged && (!sameAccount || remote.revision !== base.revision)) {
          return showConflict(remote);
        }
        if (choice === "remote" || (!choice && !localChanged)) {
          if (moduleDialog.open) return;
          replacePlan(remote.snapshot);
        }
      }

      let revision = remote?.revision;
      let stored = remoteJson;
      if (!remote || (localJson !== remoteJson && (choice === "local" || (localChanged && !choice)))) {
        const nextRevision = crypto.randomUUID();
        const row = { revision: nextRevision, snapshot: JSON.parse(localJson) };
        const table = client.from("studienplan");
        const result = remote
          ? await table.update(row).eq("user_id", userId).eq("revision", remote.revision).select("revision").maybeSingle()
          : await table.insert({ ...row, user_id: userId }).select("revision").single();
        if ((!result.error && !result.data) || result.error?.code === "23505") {
          showConflict(null);
          queued = true;
          return;
        }
        if (result.error) throw result.error;
        if (account?.id !== userId) return;
        revision = result.data.revision;
        stored = localJson;
      }

      localStorage.setItem(baseKey, JSON.stringify({ userId, revision, snapshot: stored }));
      showConflict(null);
      status.textContent = `Синхронизировано · ${account.email}`;
    } catch (error) {
      status.textContent = error?.code === "PGRST205"
        ? "В Supabase не найдена таблица плана. Выполни supabase/plan.sql в SQL Editor. Изменения сохранены в этом браузере."
        : "Синхронизация недоступна. Изменения сохранены в этом браузере.";
    } finally {
      running = retry.disabled = useLocal.disabled = useRemote.disabled = logout.disabled = false;
      if (queued) {
        queued = false;
        void sync();
      }
    }
  }

  retry.onclick = () => void sync();
  useRemote.onclick = () => void sync("remote");
  useLocal.onclick = () => void sync("local");
  window.requestPlanSync = () => void sync();
  login.onsubmit = async event => {
    event.preventDefault();
    const fields = new FormData(login);
    const button = login.querySelector("button");
    button.disabled = true;
    try {
      const { error } = await client.auth.signInWithPassword({
        email: fields.get("email"),
        password: fields.get("password")
      });
      if (error) throw error;
      login.reset();
    } catch {
      status.textContent = "Не удалось войти. Проверь почту, пароль и подключение.";
    } finally {
      button.disabled = false;
    }
  };
  logout.onclick = async () => {
    logout.disabled = true;
    try {
      const { error } = await client.auth.signOut({ scope: "local" });
      if (error) throw error;
    } catch {
      status.textContent = "Не удалось выйти. Попробуй ещё раз.";
    } finally {
      logout.disabled = false;
    }
  };

  async function connect() {
    try {
      const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
      client = createClient(config.url, config.publishableKey);
      client.auth.onAuthStateChange((_event, session) => {
        const nextAccount = session?.user ?? null;
        if (nextAccount?.id !== account?.id) showConflict(null);
        account = nextAccount;
        login.hidden = Boolean(account);
        retry.hidden = logout.hidden = !account;
        if (account) setTimeout(() => void sync(), 0);
        else status.textContent = "Войди, чтобы синхронизировать план между устройствами.";
      });
      window.addEventListener("online", () => void sync());
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) void sync();
      });
      window.addEventListener("storage", event => {
        if ([STORAGE_KEY, MOVES_KEY, EXTRA_SEMESTERS_KEY, MODULES_KEY].includes(event.key)) {
          location.reload();
        }
      });
      setInterval(() => {
        if (!document.hidden) void sync();
      }, 15000);
    } catch {
      status.textContent = "Не удалось подключиться к облаку. План сохраняется в этом браузере.";
    }
  }

  void connect();
})();
