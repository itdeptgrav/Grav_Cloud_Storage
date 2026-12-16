"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/clientApi";
import { fmtBytes, timeAgo } from "@/lib/format";
import { Button, Field, Input, Textarea, Modal, ErrorNote, StatusBadge, StatCard, EmptyState, PageHeader, SectionHeader, Skeleton, confirmAction, toast } from "@/components/ui";
import Icon from "@/components/icons";

export default function Dashboard() {
  const [overview, setOverview] = useState(null);
  const [projects, setProjects] = useState(null);
  const [showCreate, setShowCreate] = useState(false);

  async function load() {
    try { setProjects((await api.get("/api/projects")).projects); } catch { setProjects([]); }
    try { setOverview(await api.get("/api/dashboard/overview")); } catch { /* optional */ }
  }
  useEffect(() => { load(); }, []);

  const isAdmin = overview?.role === "superadmin";
  const t = overview?.totals;

  return (
    <>
      <PageHeader
        title="Dashboard"
        subtitle={isAdmin ? "Platform overview" : "Your projects and storage"}
        actions={<Button variant="primary" icon="plus" onClick={() => setShowCreate(true)}>Create Project</Button>}
      />

      {/* Storage overview */}
      <div className="eyebrow">Storage overview</div>
      {!t ? (
        <div className="grid grid-stats"><Skeleton h={78} /><Skeleton h={78} /><Skeleton h={78} /><Skeleton h={78} /></div>
      ) : isAdmin ? (
        <div className="grid grid-stats">
          <StatCard label="Active storage" value={fmtBytes(t.currentStorageBytes)} icon="database" />
          <StatCard label="Files" value={t.fileCount.toLocaleString()} icon="file" />
          <StatCard label="Projects" value={t.projects} icon="folder" />
          <StatCard label="Users" value={t.users} icon="user" />
          <StatCard label="API requests" value={t.requests.toLocaleString()} icon="activity" />
        </div>
      ) : (
        <div className="grid grid-stats">
          <StatCard label="Active storage" value={fmtBytes(t.currentStorageBytes)} icon="database" />
          <StatCard label="Files" value={t.fileCount.toLocaleString()} icon="file" />
          <StatCard label="Projects" value={t.projects} icon="folder" />
          <StatCard label="Uploads" value={t.uploads.toLocaleString()} icon="upload" />
          <StatCard label="Downloads" value={t.downloads.toLocaleString()} icon="download" />
        </div>
      )}

      {isAdmin && overview?.disk?.volume?.ok && <DiskPanel disk={overview.disk} onChanged={load} />}
      {isAdmin && <TierPanel />}

      <SectionHeader title={isAdmin ? "All projects" : "Projects"} />

      {projects === null && (
        <div className="grid grid-cards">{[0, 1, 2].map((i) => <div key={i} className="card"><Skeleton w="60%" h={16} /><Skeleton w="40%" h={12} style={{ marginTop: 12 }} /><Skeleton w="80%" h={12} style={{ marginTop: 14 }} /></div>)}</div>
      )}
      {projects && projects.length === 0 && (
        <EmptyState icon="folder" title="No projects yet" action={<Button variant="primary" icon="plus" onClick={() => setShowCreate(true)}>Create Project</Button>}>
          Create your first project to start storing files and issuing API keys.
        </EmptyState>
      )}
      {projects && projects.length > 0 && (
        <div className="grid grid-cards">
          {projects.map((p) => (
            <a key={p.id} href={`/projects/${p.id}`} className="card card-hover" style={{ textDecoration: "none", color: "var(--text)" }}>
              <div className="between" style={{ alignItems: "flex-start" }}>
                <div className="row" style={{ gap: 9, minWidth: 0 }}>
                  <span className="avatar" style={{ borderRadius: 8 }}><Icon name="folder" size={15} /></span>
                  <strong className="truncate">{p.name}</strong>
                </div>
                <StatusBadge status={p.status} />
              </div>
              <p className="muted small truncate" style={{ margin: "10px 0 0", minHeight: 16 }}>{p.description || "No description"}</p>
              <div className="row small faint" style={{ gap: 14, marginTop: 12 }}>
                <span className="row" style={{ gap: 5 }}><Icon name="database" size={13} />{fmtBytes(p.currentStorageBytes)}</span>
                <span className="row" style={{ gap: 5 }}><Icon name="file" size={13} />{p.fileCount}</span>
                <span className="spacer" />
                <span>{timeAgo(p.updatedAt)}</span>
              </div>
            </a>
          ))}
        </div>
      )}

      {showCreate && <CreateProject onClose={() => setShowCreate(false)} onCreated={load} />}
    </>
  );
}

function CreateProject({ onClose, onCreated }) {
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);

  async function create(e) {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      await api.post("/api/projects", { name, description: desc });
      toast.success("Project created");
      onClose();
      await onCreated();
    } catch (e2) { setErr(e2.message); setBusy(false); }
  }
  return (
    <Modal title="Create project" onClose={onClose}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant="primary" loading={busy} onClick={create}>Create project</Button></>}>
      <form onSubmit={create}>
        <ErrorNote>{err}</ErrorNote>
        <Field label="Project name" required><Input value={name} onChange={(e) => setName(e.target.value)} autoFocus required placeholder="GRAV CMS" /></Field>
        <Field label="Description" hint="Optional — shown on the project card."><Textarea rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Main GRAV CMS storage" /></Field>
      </form>
    </Modal>
  );
}

/** SSD → HDD tiering: where the files are, what the storage worker is doing,
 *  and the manual controls. Refreshes itself every 15 s. */
function TierPanel() {
  const [t, setT] = useState(null);
  const [busy, setBusy] = useState("");

  async function refresh() {
    try { setT(await api.get("/api/admin/storage-tier")); } catch { /* keep the last view */ }
  }
  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 15000);
    return () => clearInterval(id);
  }, []);

  async function run(action) {
    if (action === "transfer-now" && !(await confirmAction({
      title: "Transfer to HDD now?", confirmLabel: "Transfer now",
      body: `Move all ${t?.totals?.hot?.count ?? 0} file(s) on the SSD (${fmtBytes(t?.totals?.hot?.bytes || 0)}) to the archive HDD now, not just those nobody has opened for ${Math.round((t?.worker?.settings?.tierAfterHours ?? 720) / 24)} days. Each file is verified before its SSD copy is deleted, and the transfer pauses while anything is uploading.`,
    }))) return;
    setBusy(action);
    try {
      await api.post("/api/admin/storage-tier", { action });
      toast.success(action === "cleanup-now" ? "Cleanup queued — the storage worker starts it within seconds" : "Transfer queued — the storage worker starts it within seconds");
      setTimeout(refresh, 3000);
    } catch (e) { toast.error(e.message); } finally { setBusy(""); }
  }

  if (!t) return null;
  const { worker = {}, totals = {}, cold = {} } = t;
  const coldLabel = !cold.configured ? "not configured" : cold.online ? `connected · ${fmtBytes(cold.free)} free of ${fmtBytes(cold.capacity)}` : "disconnected";
  const state = !worker.alive ? "not running" : worker.current ? `moving ${worker.current.name} (${fmtBytes(worker.current.bytes || 0)})` : worker.state;
  const last = worker.lastMover;
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div className="between" style={{ gap: 12, flexWrap: "wrap" }}>
        <div className="row" style={{ gap: 8 }}><Icon name="database" size={16} style={{ color: "var(--muted)" }} /><h2 style={{ margin: 0 }}>Storage tiers</h2></div>
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm" icon="refresh" loading={busy === "cleanup-now"} onClick={() => run("cleanup-now")} disabled={!worker.alive}>Run cleanup now</Button>
          <Button size="sm" variant="primary" icon="upload" loading={busy === "transfer-now"} onClick={() => run("transfer-now")} disabled={!worker.alive || !cold.online || !totals.hot?.count}>Transfer to HDD now</Button>
        </div>
      </div>
      <div className="grid grid-3" style={{ marginTop: 14 }}>
        <StatCard label="SSD (fast)" value={fmtBytes(totals.hot?.bytes || 0)} sub={`${totals.hot?.count || 0} file(s) · ${totals.hot?.dueCount || 0} due to move`} />
        <StatCard label="HDD (archive)" value={fmtBytes(totals.cold?.bytes || 0)} sub={`${totals.cold?.count || 0} file(s) · ${coldLabel}`} />
        <StatCard label="Storage worker" value={worker.alive ? "running" : "stopped"} sub={state} />
      </div>
      <div className="row small faint" style={{ gap: 18, flexWrap: "wrap", marginTop: 10 }}>
        {worker.settings && <span>Files move to the HDD when not opened for {Math.round(worker.settings.tierAfterHours / 24)} days, and come back when opened · trash purged after {worker.settings.trashRetentionDays} d (nightly, {String(worker.settings.cleanupHour).padStart(2, "0")}:00)</span>}
        {last && <span>Last transfer {timeAgo(last.at)}: {last.moved} file(s), {fmtBytes(last.bytes || 0)}{last.errors ? `, ${last.errors} error(s)` : ""}{last.stoppedBy ? ` — stopped: ${last.stoppedBy}` : ""}</span>}
        {worker.lastCleanup && <span>Last cleanup {timeAgo(worker.lastCleanup.at)}</span>}
        {worker.queued > 0 && <span>{worker.queued} request(s) queued</span>}
      </div>
    </div>
  );
}

function DiskPanel({ disk, onChanged }) {
  const { volume, activeStorage, trashStorage, gravUsage, lowSpaceWarning } = disk;
  const trashedCount = disk.trashedCount || 0;
  const missing = disk.trashMissingCount || 0;
  const pct = volume.capacity ? (volume.used / volume.capacity) * 100 : 0;
  const [busy, setBusy] = useState(false);

  async function emptyTrash() {
    const records = trashedCount + missing;
    if (!(await confirmAction({
      title: "Empty trash?", danger: true, confirmLabel: "Empty trash",
      body: `Permanently delete ${trashedCount} trashed file(s) (${fmtBytes(trashStorage)}) from every project, ignoring the retention window${missing ? `, and clear ${missing} trash record(s) whose files are already gone` : ""}. Active files are not touched. This cannot be undone.`,
    }))) return;
    setBusy(true);
    try {
      const r = await api.post("/api/admin/maintenance", { action: "empty-trash" });
      toast.success(`Trash emptied: ${r.purged} of ${records} record(s), ${fmtBytes(r.bytes || 0)} freed`);
      await onChanged();
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  }
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <div className="between">
        <div className="row" style={{ gap: 8 }}><Icon name="hardDrive" size={16} style={{ color: "var(--muted)" }} /><h2 style={{ margin: 0 }}>Storage disk</h2></div>
        {lowSpaceWarning && <span className="badge badge-warn"><Icon name="alertTri" size={12} />{pct.toFixed(0)}% full</span>}
      </div>
      <div className="meter" style={{ margin: "13px 0 8px" }}><i className={lowSpaceWarning ? "warn" : ""} style={{ width: `${pct}%` }} /></div>
      <div className="row small faint" style={{ gap: 18, flexWrap: "wrap" }}>
        <span>Capacity {fmtBytes(volume.capacity)}</span>
        <span>Used {fmtBytes(volume.used)} ({pct.toFixed(1)}%)</span>
        <span>Free {fmtBytes(volume.free)}</span>
      </div>
      <div className="grid grid-3" style={{ marginTop: 14 }}>
        <StatCard label="Active" value={fmtBytes(activeStorage)} sub="live files" />
        <StatCard label="Trash" value={fmtBytes(trashStorage)} sub={trashedCount ? `${trashedCount} file(s) pending purge` : "empty"} />
        <StatCard label="On disk" value={fmtBytes(gravUsage)} sub="active + trash" />
      </div>
      {(trashedCount > 0 || missing > 0) && (
        <div className="between" style={{ marginTop: 12, gap: 12, flexWrap: "wrap" }}>
          <span className="small faint">
            {missing > 0 && `${missing} trash record(s) point at files that are already gone (${fmtBytes(disk.trashMissingRecordedBytes || 0)} recorded, 0 B on disk). `}
            Trashed files can still be restored from their project until the trash is emptied.
          </span>
          <Button size="sm" variant="danger" icon="trash" loading={busy} onClick={emptyTrash}>Empty trash</Button>
        </div>
      )}
    </div>
  );
}
