import { getLang, t } from "./i18n";
import { INITIAL_STATE, type OfficeState } from "./sim/model";
import { reduce } from "./sim/reducer";
import { filterStateByRepo } from "./sim/selectors";
import { createOffice3D, type Office3DHandle } from "./render3d/Office3D";
import { roomStyleForTemplate, type RoomStyle } from "./render3d/rooms";
import { initialQuality, watchQuality } from "./render3d/quality";
import { scrumSummary, type WallBoardData } from "./ui/wallBoardData";
import { MockEventSource } from "./events/MockEventSource";
import { WebSocketEventSource, wsBase } from "./events/WebSocketEventSource";
import { buildScenario } from "./events/scenario";
import { mountControls } from "./ui/controls";
import { mountSidePanel } from "./ui/sidePanel";
import { mountBoard } from "./ui/board";
import { mountCosts, type CostWindow, type CostsPayload, type ScorecardPayload } from "./ui/costs";
import { mountOutputs, type OutputFile } from "./ui/outputs";
import type { WorkItemsFile } from "./ui/workItems";
import { mountNavbar, type NavItem } from "./ui/navbar";
import { mountKanban, type KanbanItem } from "./ui/kanban";
import { mountActivityLog, type TranscriptRow } from "./ui/activityLog";
import { mountSettings, type HarnessStatus } from "./ui/settings";
import { mountInterventionQueue, shouldOpenInbox, waitingCount } from "./ui/interventionQueue";
import { mountNotifier } from "./ui/notify";
import { mountOrgChart } from "./ui/orgchart";
import { mountBuildingView } from "./ui/buildingView";
import { ApprovalsStore } from "./ui/approvals";
import { mountApprovalCards } from "./ui/approvalCards";
import { mountAgentMenu } from "./ui/agentMenu";
import { openProjectTerminal, revealAgentFile, revealAgentFolder, revealProject, uploadToInbox } from "./ui/officeActions";
import { openTerminalFor, sessionActions } from "./ui/sessionActions";
import { mountToast } from "./ui/toast";
import { RadarStore } from "./ui/radar"; // lane L4
import { mountInterventionStats, type InterventionSummary } from "./ui/interventionStats"; // lane L4
import { downloadShareImage } from "./ui/waitShare"; // lane R
import { mountOfficeTabs, TAB_ALL, type TabKey } from "./ui/officeTabs";
import { mountTimelineBar, type ReplayView } from "./ui/timelineBar";
import { mountChatBox, type ChatBoxHandle } from "./ui/chatBox";
import { mountProjectsOverview, type OverviewProject, type Role } from "./ui/projectsOverview"; // lane L5
import { mountHiringHall, type HiringHallHandle, type RosterPayload } from "./ui/hiringHall";
import { mountTemplates, type ApplyResult, type TemplateSummary } from "./ui/templates";
import { mountDocs } from "./ui/docs"; // lane L7
import { getActiveProject, httpDocsApi, parseDocHash, pickProject, resolveEntryView, type ProjectInfo } from "./ui/docsModel"; // lane L7
import { EventRecorder } from "./replay/recorder";
import { createSfx } from "./audio/sfx";
import type { EventSource } from "./events/EventSource";
// lane L2: approval modes + data rules
import { PolicyAlertsStore } from "./ui/policyAlerts";
import { mountPolicyPanel, type AuditRow, type PolicyBody, type PolicyPanelHandle, type ProjectPolicy } from "./ui/policyPanel";
// lane L9: presentation mode (data-layer masking)
import { installPresentationMode, isPresentationMode, mountCleanHud, mountPresentationToggle } from "./presentation";
import { mountFirstRun, withoutDemo } from "./ui/firstRun"; // lane I

/** "" = the All tab's office; otherwise the repo name. */
const ALL_KEY = "";
const keyOf = (tab: TabKey): string => (tab.kind === "all" ? ALL_KEY : tab.repo);

async function boot(): Promise<void> {
  installPresentationMode(); // lane L9: must run before anything fetches or opens a socket
  // The office is 3D (Phase 4 cutover complete — Pixi is gone). One scene, fed
  // the repo-filtered state; the tab filter is what makes desks per-repo.
  //
  // It is allowed to fail. WebGL can be missing or blocked (old GPU, driver,
  // remote desktop, a VM without acceleration) and THREE.WebGLRenderer throws on
  // construction. This is the first thing boot() does, so an unguarded throw
  // would take the WHOLE app down — navbar, Board, Activity, Spend, Settings —
  // leaving a blank page. The office is the nice-to-have; those panels
  // are the job. So: degrade to a message and keep going.
  let office3d: Office3DHandle | null = null;
  // What clicking a prop, a desk or a character does is wired at the END of boot, once every
  // panel it opens exists; a click before that does nothing.
  const late: {
    furniture?: (id: string, mods?: { shiftKey: boolean }) => void;
    seat?: (s: { agentId?: string; part: "screen" | "desk"; ceo: boolean }) => void;
    menu?: (agentId: string, x: number, y: number) => void;
  } = {};
  try {
    office3d = createOffice3D({
      onPick: (agentId) => sidePanel.show(agentId),
      onFurniture: (id, mods) => late.furniture?.(id, mods),
      onSeat: (seat) => late.seat?.(seat),
      onAgentMenu: (agentId, x, y) => late.menu?.(agentId, x, y),
    });
    document.querySelector<HTMLElement>("#app")!.appendChild(office3d.canvas);
    office3d.resize();
    addEventListener("resize", () => office3d?.resize());
  } catch (err) {
    console.warn("[office] 3D unavailable — falling back to panels only:", err);
    const host = document.querySelector<HTMLElement>("#app")!;
    const box = document.createElement("div");
    box.className = "office-fallback";
    box.innerHTML =
      `<h2>${t("webgl.title")}</h2>` +
      `<p>${t("webgl.body")}</p>` +
      `<p>${t("webgl.stillWorks")}</p>` +
      `<p class="hint">${t("webgl.hint")}</p>`;
    host.appendChild(box);
  }

  // sim state: events in, immutable state out. While a replay is active the
  // screen shows replayView.state; the live state keeps updating underneath
  // (and the recorder keeps recording) so "Live" always returns to now.
  let state: OfficeState = INITIAL_STATE;
  let replayView: ReplayView | null = null;
  const current = () => replayView?.state ?? state;
  const recorder = new EventRecorder();
  const sfx = createSfx(); // R10: ambient office sound, opt-in (default off)

  // Latest wall-board snapshot (Scrum / Velocity); null fields → boards show
  // "daemon offline". Refreshed on a slow timer below, pushed into the office.
  let wallBoardData: WallBoardData = { scrum: null, velocityUsd: null };
  // PM chat (Round 5: one PM per repo): office key -> that office's PM session
  // id. The 3D office pins whichever one belongs to the active tab (see ticker).
  const pmPins = new Map<string, string>();

  // Live pipeline (packages/daemon) is the DEFAULT — real data is the soul.
  // ?mock=1 → mock scenario (dev/demo); ?ws=1 kept as an explicit alias.
  // ?stress=N → N extra background agents for the perf check.
  const params = new URLSearchParams(location.search);
  const stress = Number(params.get("stress") ?? "0") || 0;
  const useWs = params.get("mock") !== "1";

  // ?focus=<agentId> — deep link from a macOS notification click: once the
  // agent shows up in state (the daemon backlog fills it in right after
  // connect), jump to their repo tab, pan the camera and open the side
  // panel. Expires after 30s so a stale link can't yank the camera later.
  let pendingFocus = params.get("focus");
  const pendingFocusDeadline = Date.now() + 30_000;

  // Spike R5②: pending PermissionRequests answerable from the office. Lives
  // outside the sim reducer/protocol (UI-only state) — tapped straight off
  // the raw daemon frames so approving a tool call never touches agent
  // status logic. Mock mode has no daemon, so no approvals either.
  // The same raw tap feeds the Hiring Hall (roster_updated / chat_message) —
  // hiringHall is mounted further down, before source.start() fires.
  let hiringHall: HiringHallHandle | null = null;
  const approvals = useWs ? new ApprovalsStore() : undefined;
  const policyAlerts = useWs ? new PolicyAlertsStore() : undefined; // lane L2: data-rule warnings
  const radar = useWs ? new RadarStore() : undefined; // lane L4: collision alerts, same raw tap
  const source: EventSource = useWs
    ? new WebSocketEventSource(undefined, undefined, (raw) => {
        approvals!.onRaw(raw);
        policyAlerts!.onRaw(raw);
        radar!.onRaw(raw); // lane L4
        hiringHall?.onRaw(raw);
      })
    : new MockEventSource(buildScenario(stress));
  approvals?.backfill();
  radar?.backfill(); // lane L4
  if (radar) setInterval(() => void radar.backfill(), 30_000); // lane L4: drops alerts whose "resolved" frame this page missed

  source.subscribe((event) => {
    recorder.record(event);
    state = reduce(state, event);
    sfx.onEvent(event); // R10: ambient sound reacts to the live/mock event stream
  });

  // Mission Control panels (plain DOM, outside the canvas). In live mode the
  // side panel fetches the last transcript lines from the daemon's HTTP
  // endpoint (same host/port as the WS); mock mode leaves a placeholder.
  const fetchTranscript = useWs
    ? (sessionId: string, limit: number) =>
        fetch(
          `/transcript?sessionId=${encodeURIComponent(sessionId)}&limit=${limit}`,
        ).then((r) => r.json())
    : undefined;
  const fetchWorkItems = useWs
    ? (): Promise<WorkItemsFile> =>
        fetch("/work-items").then((r) => r.json())
    : undefined;
  // R13-B: kanban reads/writes work items through the daemon's project-scoped
  // /items contract (project slug "agent-office"). Live mode only, like the
  // other fetch helpers; mock leaves them undefined → mountKanban shows a placeholder.
  const fetchItems = useWs
    ? (project: string, source?: string): Promise<{ items: KanbanItem[] }> =>
        fetch(
          `/items?project=${encodeURIComponent(project)}${
            source ? `&source=${encodeURIComponent(source)}` : ""
          }`,
        ).then((r) => r.json())
    : undefined;
  const addItem = useWs
    ? (body: { project: string; title: string; source: string }): Promise<unknown> =>
        fetch("/items", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }).then((r) => r.json())
    : undefined;
  // The activity log reads the daemon's merged /transcript (no sessionId —
  // last N events across every session). Live mode only, like fetchItems;
  // mock leaves it undefined → mountActivityLog shows a placeholder.
  const fetchRecentTranscript = useWs
    ? (limit = 100): Promise<TranscriptRow[]> =>
        fetch(`/transcript?limit=${limit}`).then((r) => r.json())
    : undefined;
  const sidePanel = mountSidePanel(
    document.querySelector<HTMLElement>("#side-panel")!,
    fetchTranscript,
    fetchWorkItems,
    // PM characters get a "Resume in Claude" row — the PM is a
    // real Claude Code session, resumable in a terminal via `claude --resume`.
    (a) => {
      for (const id of pmPins.values()) {
        if (id === a.sessionId) {
          return a.cwd ? `cd "${a.cwd}" && claude --resume ${a.sessionId}` : null;
        }
      }
      return null;
    },
  );
  mountBoard(document.querySelector<HTMLElement>("#board")!, fetchWorkItems);

  // R13-B: navbar rail + kanban view. The navbar emits a key; setView maps it
  // to body[data-view] (CSS shows/hides the matching panel).
  //
  // Opens to the office, live or mock — unless an agent is already waiting on you: then the
  // "Needs you" inbox opens instead (decision 2026-12-08, replacing "a refresh always lands on
  // the office"). Nobody waiting keeps the old behaviour. See the 4 Hz tick below.
  const navbarItems: NavItem[] = [
    { key: "inbox", icon: "❗", label: t("nav.inbox") },
    { key: "office", icon: "🏢", label: t("nav.office") },
    { key: "projects", icon: "🧭", label: t("nav.projects") }, // lane L5
    { key: "kanban", icon: "🗂", label: t("nav.board") },
    { key: "docs", icon: "📄", label: t("nav.docs") }, // lane L7
    { key: "log", icon: "🕑", label: t("nav.log") },
    { key: "costs", icon: "💰", label: t("nav.costs") },
    { key: "settings", icon: "⚙", label: t("nav.settings") },
  ];
  const kanban = mountKanban(document.querySelector<HTMLElement>("#kanban")!, {
    project: getActiveProject() ?? "agent-office", // the project the Documents tab / wizard last used
    ...(fetchItems ? { fetchItems } : {}),
    ...(addItem ? { addItem } : {}),
    // R13-B-3: "Giao cho PM" on an idea → pre-fill the PM chat (closure reads
    // chatHandle at click time; it's assigned later in boot when useWs mounts
    // the box, null in mock → no-op). Does NOT auto-send.
    onAssignToPM: (item) =>
      chatHandle?.prefill(t("kanban.askPm", { title: item.title })),
    // lane L7: a card created by "Request changes" links back to its document
    onOpenDoc: (project, path) => {
      setView("docs");
      void docs.open(project, path);
    },
  });
  // lane L7: Documents tab — browse, comment, approve, edit. Live mode only.
  const docs = mountDocs(document.querySelector<HTMLElement>("#docs")!, {
    ...(useWs ? { api: httpDocsApi() } : {}),
    askPm: (text) => chatHandle?.prefill(text),
  });
  const activityLog = mountActivityLog(document.querySelector<HTMLElement>("#log")!, {
    ...(fetchRecentTranscript ? { fetchTranscript: fetchRecentTranscript } : {}),
  });
  let policyPanel: PolicyPanelHandle | undefined; // lane L2: assigned once the office tabs exist (setView reads it)
  // lane L5: every project's PM / approvals / members in one screen. Live mode only.
  const jsonOrThrow = async (res: Response): Promise<any> => {
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
    return body;
  };
  const postJson = (path: string, body: unknown): Promise<any> =>
    fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(jsonOrThrow);
  const projectsView = mountProjectsOverview(document.querySelector<HTMLElement>("#projects-overview")!, {
    ...(useWs
      ? {
          fetchOverview: (): Promise<{ projects: OverviewProject[] }> => fetch("/overview").then(jsonOrThrow),
          fetchChannels: () => fetch("/channels").then(jsonOrThrow),
          makeCode: (project: string, role: Role) => postJson("/pairing", { project, role }),
          removeMember: (project: string, id: string): Promise<void> => postJson("/members/remove", { project, id }),
          onOpenPm: (slug: string) => chatHandle?.selectProject(slug),
        }
      : {}),
  });
  // refresh lands on the office (2026-07-22) — except for non-coder templates (lane L7), which open
  // to PM chat + Documents: their people never asked for a 3D office.
  const homeView = useWs ? await resolveEntryView(httpDocsApi()) : "office";
  const navbar = mountNavbar(document.querySelector<HTMLElement>("#navbar")!, {
    items: navbarItems,
    active: homeView,
    onSelect: (key) => setView(key),
  });
  let userMoved = false; // set by any navigation that is not the automatic inbox opening
  function setView(key: string, auto = false): void {
    if (!auto) userMoved = true;
    document.body.dataset.view = key;
    navbar.select(key);
    if (key === "kanban") kanban.refresh();
    if (key === "docs") void docs.refresh();
    if (key === "log") activityLog.refresh();
    if (key === "projects") projectsView.refresh();
    if (key === "costs") costs.expand();
    if (key === "settings") settings.refresh();
    if (key === "settings") policyPanel?.refresh(); // lane L2
  }

  // Spend dashboard — the agent company's payroll, in effect.
  const fetchCosts = useWs
    ? (w: CostWindow): Promise<CostsPayload> =>
        fetch(`/costs?window=${w}`).then((r) => r.json())
    : undefined;
  // lane L3: per-lane review/job scorecard next to the spend tables
  const fetchScorecard = useWs
    ? (days: number): Promise<ScorecardPayload> => fetch(`/scorecard?days=${days}`).then((r) => r.json())
    : undefined;
  const costs = mountCosts(document.querySelector<HTMLElement>("#costs")!, fetchCosts, fetchWorkItems, fetchScorecard);

  // Settings: a real status screen — daemon connection + which agent CLIs
  // the app sees. Harness list is live-only; the WS reports connection changes.
  const policyRoot = document.createElement("div"); // lane L2: filled by mountPolicyPanel once the tabs exist
  const settings = mountSettings(document.querySelector<HTMLElement>("#settings")!, {
    ...(useWs ? { extra: policyRoot } : {}),
    // the daemon this page actually talks to (on-prem: any host/port) — but not a LAN IP or tunnel domain on a projector
    daemonUrl: isPresentationMode() ? "this-machine" : wsBase().replace(/^wss?:\/\//, ""),
    ...(useWs
      ? {
          fetchHarnesses: (): Promise<HarnessStatus[]> =>
            fetch("/harnesses").then((r) => r.json()),
          probeHarness: (key: string): Promise<HarnessStatus[]> =>
            fetch(`/harnesses?probe=${encodeURIComponent(key)}`).then((r) => r.json()),
        }
      : {}),
  });
  if (source instanceof WebSocketEventSource) {
    source.onStatus = (c) => settings.setConnected(c);
  }

  // Open the home view only now: setView reaches for `costs` and `settings`,
  // declared just above. Called any earlier it works purely by luck — homeView
  // happens never to be "costs" or "settings", and the day it is, boot dies on a
  // TDZ ReferenceError with nothing on screen to explain why.
  setView(homeView, true);
  const bootedAt = Date.now();
  document.documentElement.lang = getLang();

  // lane L7: `#doc=<project>/<path>` deep links (kanban cards, messages) open that document
  const openDocFromHash = (): void => {
    const target = parseDocHash(location.hash);
    if (!target) return;
    setView("docs");
    void docs.open(target.project, target.path);
  };
  addEventListener("hashchange", openDocFromHash);
  openDocFromHash();

  // Filing cabinet: click the sprite in the
  // office (a tagged prop the 3D raycast resolves) → daemon's GET /outputs / POST /open.
  const fetchOutputs = useWs
    ? (): Promise<{ files: OutputFile[] }> =>
        fetch("/outputs").then((r) => r.json())
    : undefined;
  const openPath = useWs
    ? (path: string, reveal?: boolean): Promise<void> =>
        fetch("/open", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path, reveal }),
        })
          .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
          })
          .catch((error: unknown) => {
            // outputs.ts's click handler fires-and-forgets openPath() with no
            // .catch of its own, so a daemon-side failure has to surface itself
            // here — reuse the outputs panel's own error style (same .empty
            // class it already uses for the daemon-unreachable message).
            document
              .querySelector("#outputs .outputs-panel h2")
              ?.insertAdjacentHTML(
                "afterend",
                `<p class="empty">${t("office.openFailed", { error: error instanceof Error ? error.message : String(error) })}</p>`,
              );
          })
    : undefined;
  const outputsPanel = mountOutputs(document.querySelector<HTMLElement>("#outputs")!, fetchOutputs, openPath);

  // Live wall boards (wi-office-makeover): refresh Scrum + Velocity every 45s
  // from the same daemon endpoints, push the snapshot to every open office.
  // Any fetch failing leaves that half null → the board shows "daemon offline"
  // rather than stale-forever numbers. Live mode only (mock has no daemon).
  if (fetchWorkItems && fetchCosts) {
    const refreshBoards = async (): Promise<void> => {
      const [scrum, velocityUsd] = await Promise.all([
        fetchWorkItems().then((f) => scrumSummary(f.items)).catch(() => null),
        fetchCosts("24h").then((c) => c.totalUsd).catch(() => null),
      ]);
      wallBoardData = { scrum, velocityUsd };
      office3d?.renderBoards(wallBoardData);
    };
    refreshBoards();
    setInterval(refreshBoards, 45_000);
  }

  // chatbox talks to the PM of the active tab — wired below (mounted later)
  let chatHandle: ChatBoxHandle | null = null;
  // lane L8 wiring: each office tab gets the room of its project's template (dev floor, content
  // studio, sales floor). Repo names come from /policy (the names the tabs use), templates from
  // /projects. The "All" tab uses the shared style when every project agrees, else the dev floor.
  // An explicit ?room= stays a manual override.
  const roomByRepo = new Map<string, RoomStyle>();
  const slugByRepo = new Map<string, string>(); // and the project the Board shows for that tab
  let boardSeeded = false;
  let activeRepo: string | null = null;
  const applyRoom = (): void => {
    if (!office3d || new URLSearchParams(location.search).has("room")) return;
    const styles = [...new Set(roomByRepo.values())];
    const style = activeRepo ? roomByRepo.get(activeRepo) : styles.length === 1 ? styles[0] : undefined;
    const next = style ?? "dev";
    if (office3d.roomStyle() !== next) office3d.setRoomStyle(next);
  };
  const refreshRooms = async (): Promise<void> => {
    try {
      const [projects, policies] = await Promise.all([
        fetch("/projects").then((r) => (r.ok ? r.json() : [])) as Promise<ProjectInfo[]>,
        fetch("/policy").then((r) => (r.ok ? r.json() : { projects: [] })) as Promise<{ projects: { slug: string; repo: string }[] }>,
      ]);
      const templateOf = new Map(projects.map((p) => [p.slug, p.template ?? null]));
      roomByRepo.clear();
      slugByRepo.clear();
      for (const p of policies.projects ?? []) {
        roomByRepo.set(p.repo, roomStyleForTemplate(templateOf.get(p.slug)));
        slugByRepo.set(p.repo, p.slug);
      }
      applyRoom();
      // the Board starts on the only project there is, when there is just one
      // the Board opens on the remembered project if it still exists, else the first one — ONCE: after
      // that the office tabs drive it, and the 60s refresh must not pull it back
      if (!boardSeeded) {
        // a tab clicked before this first answer wins; the flag is only spent once a project was set
        const start = (activeRepo && slugByRepo.get(activeRepo)) || pickProject(projects, getActiveProject())?.slug;
        if (start) {
          boardSeeded = true;
          kanban.setProject(start);
        }
      }
    } catch {
      // the office still works on the default floor
    }
  };
  if (useWs) {
    void refreshRooms();
    setInterval(() => void refreshRooms(), 60_000);
  }
  const tabs = mountOfficeTabs(document.querySelector<HTMLElement>("#office-tabs")!, (tab) => {
    const repo = tab.kind === "repo" ? tab.repo : null;
    chatHandle?.setRepo(repo);
    hiringHall?.setRepo(repo);
    activeRepo = repo; // lane L8 wiring
    applyRoom();
    const slug = repo ? slugByRepo.get(repo) : undefined;
    if (slug) {
      kanban.setProject(slug); // the Board follows the office tab's project
      boardSeeded = true; // a tab choice also uses up the one-time start seed
    }
  });

  // lane L2: approval modes + data rules (Settings block) and the mode badge on each office tab.
  // The tab badges are refreshed quietly every 30s so a mode changed elsewhere shows up.
  if (useWs) {
    // a 403 (opened over the LAN before L1's access rules exist) must reject, not hand back an error body
    const json = <T,>(r: Response): Promise<T> => (r.ok ? (r.json() as Promise<T>) : Promise.reject(new Error(`HTTP ${r.status}`)));
    policyPanel = mountPolicyPanel(policyRoot, {
      fetchPolicies: () => fetch("/policy").then((r) => json<{ projects: ProjectPolicy[] }>(r)).then((b) => b.projects),
      savePolicy: (slug: string, policy: PolicyBody) =>
        fetch("/policy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project: slug, policy }),
        }).then((r) => ({ ok: r.ok, status: r.status })),
      fetchAudit: (slug: string | null) =>
        fetch(`/policy/audit?limit=50${slug ? `&project=${encodeURIComponent(slug)}` : ""}`)
          .then((r) => json<{ items: AuditRow[] }>(r))
          .then((b) => b.items),
      onModes: (modes) => tabs.setPolicyModes(modes),
    });
    void policyPanel.refreshModes();
    setInterval(() => void policyPanel?.refreshModes(), 30_000);
  }

  // Hiring Hall (wi-hiring-hall): click the reception desk → recruitment
  // panel (the roster comes from the daemon; the form asks the PM to hire via
  // POST /chat and the company-hire skill). New roster members walk in
  // through the door of whatever office is on screen.
  const fetchRoster = useWs
    ? (): Promise<RosterPayload> => fetch("/roster").then((r) => r.json())
    : undefined;
  hiringHall = mountHiringHall(document.querySelector<HTMLElement>("#hiring-hall")!, {
    ...(fetchRoster ? { fetchRoster } : {}),
    walkIn: (name) => office3d?.walkInGreeter(name),
  });

  // Company in a box: browse templates/ and apply one onto the real roster (the
  // daemon backs it up first). Live mode only — applying needs the daemon.
  const fetchTemplates = useWs
    ? (): Promise<TemplateSummary[]> => fetch("/templates").then((r) => r.json())
    : undefined;
  const applyTemplate = useWs
    ? async (name: string): Promise<ApplyResult> => {
        const res = await fetch("/templates/apply", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const body = (await res.json()) as ApplyResult & { error?: string };
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        return body;
      }
    : undefined;
  mountTemplates(document.querySelector<HTMLElement>("#templates")!, {
    ...(fetchTemplates ? { fetchTemplates } : {}),
    ...(applyTemplate ? { applyTemplate } : {}),
  });

  // Jump to an agent: switch to its repo's tab if needed, pan the camera to
  // the character, open the side panel. Shared by the intervention queue and
  // the org chart.
  const focusAgent = (agentId: string): void => {
    const agent = current().agents.get(agentId);
    if (agent && tabs.active.kind === "repo" && agent.repo !== tabs.active.repo) {
      tabs.select({ kind: "repo", repo: agent.repo });
    }
    office3d?.focusAgent(agentId);
    sidePanel.show(agentId);
  };

  // Intervention queue is deliberately GLOBAL (reads the full state): an
  // alert in repo B must be visible while you watch repo A. Clicking an item
  // jumps to that repo's tab (unless "All" already shows it) and pans there.
  const queue = mountInterventionQueue(
    document.querySelector<HTMLElement>("#queue-panel")!,
    // the 3D office and side panel only exist on the office screen: go there first
    (agentId) => {
      if ((document.body.dataset.view ?? "office") !== "office") setView("office");
      focusAgent(agentId);
    },
    approvals,
    policyAlerts, // lane L2
    radar, // lane L4
  );
  // lane L4: time-to-intervene card (live mode only — it reads the daemon's metrics)
  if (useWs) {
    const ivRoot = document.createElement("div");
    ivRoot.id = "intervention-stats";
    document.body.appendChild(ivRoot);
    mountInterventionStats(
      ivRoot,
      (days): Promise<InterventionSummary> => fetch(`/metrics/intervention?days=${days}`).then((r) => r.json()),
      // Present mode on: the summary arrived already aliased, so project rows may go in the image
      (summary) => downloadShareImage(summary, { showProjects: isPresentationMode() }),
    );
  }

  // THE ONE THING: ❗ out of the 3D window → OS notification (native toast on
  // the customer's Windows + taskbar badge). Same alert signal as the queue.
  const notifier = mountNotifier(focusAgent);

  // Org chart overlay, next to the Board: who spawned whom,
  // per repo. Defaults to the active tab's repo; All groups by repo.
  mountOrgChart(
    document.querySelector<HTMLElement>("#orgchart")!,
    () => tabs.active,
    current,
    focusAgent,
  );

  // Building view: every repo as a floor — click one to
  // jump to its tab. Reads the same repoTabs selector the tab bar uses.
  mountBuildingView(
    document.querySelector<HTMLElement>("#building")!,
    current,
    () => Date.now(),
    (repo) => tabs.select({ kind: "repo", repo }),
  );

  // Replay / time-lapse timeline (bottom bar). At ≥4× characters teleport
  // between stations instead of walking and speech bubbles stay off.
  // Per-tab replay needs nothing extra: replay state flows through current()
  // and is filtered by the active tab exactly like live state.
  mountTimelineBar(document.querySelector<HTMLElement>("#timeline-bar")!, recorder, (view) => {
    replayView = view;
  }, () => office3d?.canvas ?? document.createElement("canvas")); // 🎬 records the office canvas

  // PM chatbox (live mode only): talk to the active tab's PM via the daemon's
  // POST /chat. Each repo's PM is pinned to the CEO desk of ITS office (the
  // CEO" — art round 2 draws the real furniture); the default repo's PM also
  // takes the All office's desk. Streaming reply text is injected as
  // agent_message so the speech bubble shows the answer while the PM types.
  if (useWs) {
    const showChatBubble = (sessionId: string, text: string): void => {
      state = reduce(state, {
        v: 0,
        id: `chat-bubble:${sessionId}:${Date.now()}`,
        type: "agent_message",
        timestamp: Date.now(),
        sessionId,
        agentId: sessionId,
        parentId: null,
        text,
      });
    };
    // voice (R6): while TTS reads a reply aloud, re-inject the last line every
    // 3s so the PM's bubble stays lit past its 4s lifetime (no new sprite API)
    const lastReplyLine = new Map<string, string>();
    let bubbleKeepAlive: ReturnType<typeof setInterval> | null = null;
    chatHandle = mountChatBox({
      onPmSession: (repo, sessionId, isDefaultRepo) => {
        pmPins.set(repo, sessionId);
        if (isDefaultRepo) pmPins.set(ALL_KEY, sessionId);
        // the 3D office re-pins from pmPins every tick, so nothing to push here
      },
      onAssistantText: (sessionId, text) => {
        lastReplyLine.set(sessionId, text);
        showChatBubble(sessionId, text);
      },
      onPmSpeaking: (sessionId, speaking) => {
        if (bubbleKeepAlive) clearInterval(bubbleKeepAlive);
        bubbleKeepAlive = null;
        if (!speaking) return;
        bubbleKeepAlive = setInterval(() => {
          const text = lastReplyLine.get(sessionId);
          if (text) showChatBubble(sessionId, text);
        }, 3_000);
      },
    });
  }


  // 4 Hz is plenty for text panels and keeps DOM work off the render loop
  setInterval(() => {
    if (pendingFocus) {
      const agent = current().agents.get(pendingFocus);
      if (agent) {
        if (agent.repo) tabs.select({ kind: "repo", repo: agent.repo });
        office3d?.focusAgent(pendingFocus);
        sidePanel.show(pendingFocus);
        pendingFocus = null;
      } else if (Date.now() > pendingFocusDeadline) {
        pendingFocus = null;
      }
    }
    queue.render(current());
    // count on the nav badge + tab title, never counting the labelled sample
    const waiting = waitingCount(withoutDemo(current()), { approvals, policyAlerts, radar });
    navbar.setBadge("inbox", waiting);
    document.title = waiting > 0 ? `(${waiting}) ${t("app.title")}` : t("app.title");
    if (shouldOpenInbox({ homeView, userMoved, elapsedMs: Date.now() - bootedAt, waiting })) setView("inbox", true);
    notifier.sync(withoutDemo(current())); // lane I: the labelled sample must never raise an OS toast or dock badge
    sidePanel.render(current(), replayView?.now);
    tabs.render(current());
  }, 250);

  // Render loop (rAF — the office owns its renderer now that Pixi is gone).
  let fps = 0, fpsFrames = 0, fpsSince = performance.now(), lastFrame = performance.now();
  // Quality watchdog — the rule itself lives in render3d/quality.ts so it can be
  // tested; rAF can't be driven from a test.
  let quality = initialQuality();
  function frame(now: number): void {
    const dtMs = Math.min(now - lastFrame, 100); // clamp: a backgrounded tab must not jump
    lastFrame = now;
    fpsFrames++;
    if (now - fpsSince >= 500) {
      fps = (fpsFrames * 1000) / (now - fpsSince);
      fpsFrames = 0;
      fpsSince = now;
      const verdict = watchQuality(quality, fps, now, !document.hidden);
      quality = verdict.state;
      if (verdict.degrade && office3d) {
        office3d.setQuality("low");
        console.warn(`[office] ${fps.toFixed(0)} fps — shadows off to keep it usable.`);
      }
    }

    const activeKey = keyOf(tabs.active);
    const s = activeKey === ALL_KEY ? current() : filterStateByRepo(current(), activeKey);
    // one 3D scene (not one per tab), so the CEO desk follows the active tab's PM
    office3d?.pinAgent(pmPins.get(activeKey) ?? null);
    office3d?.tick(s, dtMs, replayView ? { now: replayView.now, instant: replayView.speed >= 4 } : undefined);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  if (useWs) mountFirstRun({ getState: () => state, setState: (s) => { state = s; }, resetTab: () => tabs.select(TAB_ALL) }); // lane I: labelled sample when nothing real runs

  // debug handle for dev-tools poking; not part of the public surface
  (window as unknown as Record<string, unknown>).__office3d = office3d;
  (window as unknown as Record<string, unknown>).__office = {
    getState: () => state,
    setState: (s: OfficeState) => {
      state = s;
    },
    tabs,
    source,
    recorder,
    hiringHall,
    getReplayView: () => replayView,
  };

  const controlsRoot = document.querySelector<HTMLElement>("#controls")!;
  if (source instanceof MockEventSource) {
    mountControls(
      controlsRoot,
      source,
      () => {
        state = INITIAL_STATE;
        tabs.select(TAB_ALL);
      },
      () => fps,
    );
  } else {
    // live status in a child span (not root.textContent) so the sfx toggle
    // appended below survives onStatus re-renders.
    const status = document.createElement("span");
    status.textContent = t("office.connecting", { url: wsBase() });
    controlsRoot.append(status);
    if (source instanceof WebSocketEventSource) {
      source.onStatus = (connected) => {
        status.textContent = connected
          ? `live: ${wsBase()}`
          : t("office.offline");
        status.style.color = connected ? "" : "#f87171";
      };
    }
  }
  // R10 ambient sound toggle — appended last so it survives both mountControls
  // (mock, which sets root.innerHTML) and the live status span above.
  const sfxBtn = document.createElement("button");
  const paintSfx = (): void => {
    sfxBtn.textContent = sfx.enabled() ? "🔊" : "🔇";
    sfxBtn.classList.toggle("sfx-on", sfx.enabled());
  };
  sfxBtn.title = t("office.soundTitle");
  sfxBtn.addEventListener("click", () => {
    sfx.setEnabled(!sfx.enabled());
    paintSfx();
    sfxBtn.blur();
  });
  paintSfx();
  controlsRoot.append(sfxBtn);
  mountPresentationToggle(controlsRoot); // lane L9
  mountCleanHud(() => replayView); // lane L9: ?clean=1 for the launch timelapse

  if (office3d) {
    // R10-b: recenter the office — undoes a drag-pan or a focus-pan.
    const recenterBtn = document.createElement("button");
    recenterBtn.textContent = t("office.center");
    recenterBtn.title = t("office.centerTitle");
    recenterBtn.addEventListener("click", () => {
      office3d?.recenter();
      recenterBtn.blur();
    });
    controlsRoot.append(recenterBtn);

    // Lights-off (cinematic) — the monitors and neon carry the room on their own.
    let night = false;
    const nightBtn = document.createElement("button");
    const paintNight = (): void => {
      nightBtn.textContent = night ? t("office.lightsOn") : t("office.lightsOff");
      nightBtn.title = night ? t("office.lightsOnTitle") : t("office.lightsOffTitle");
      nightBtn.classList.toggle("sfx-on", night);
    };
    nightBtn.addEventListener("click", () => {
      night = !night;
      office3d?.setNight(night);
      paintNight();
      nightBtn.blur();
    });
    paintNight();
    controlsRoot.append(nightBtn);

    // Stand-up: pull everyone off their desks to the meeting table and back.
    let meeting = false;
    const meetBtn = document.createElement("button");
    const paintMeet = (): void => {
      meetBtn.textContent = meeting ? t("office.toDesks") : t("office.huddle");
      meetBtn.title = meeting ? t("office.toDesksTitle") : t("office.huddleTitle");
      meetBtn.classList.toggle("sfx-on", meeting);
    };
    meetBtn.addEventListener("click", () => {
      meeting = office3d?.toggleMeeting() ?? false;
      paintMeet();
      meetBtn.blur();
    });
    paintMeet();
    controlsRoot.append(meetBtn);
  }

  // ── interactive office: props, desks, right-click, approval cards, drop-to-inbox ──
  const toast = mountToast();
  /** the project the office is showing: the active tab's, else the only one, else the remembered one */
  const projectNow = (): string | null => {
    const fromTab = activeRepo ? slugByRepo.get(activeRepo) : undefined;
    if (fromTab) return fromTab;
    const all = [...new Set(slugByRepo.values())];
    return all.length === 1 ? all[0] : getActiveProject();
  };
  /** say why a host action did not happen; success needs no words (the window opens) */
  const explain = (res: { ok: boolean; status: number }): void => {
    if (res.ok) return;
    if (res.status === 403) toast(isPresentationMode() ? t("office.toast.presenting") : t("office.toast.notOwner"));
    else if (res.status === 404) toast(t("office.toast.notFound"));
    else toast(t("office.toast.failed", { status: res.status || "offline" }));
  };
  const withProject = (run: (slug: string) => Promise<{ ok: boolean; status: number }>): void => {
    const slug = projectNow();
    if (!slug) {
      toast(t("office.toast.noProject"));
      return;
    }
    void run(slug).then(explain);
  };

  late.furniture = (id, mods) => {
    if (id === "filing_cabinet") {
      if (mods?.shiftKey || !useWs) outputsPanel.show();
      else withProject(revealProject);
    } else if (id === "reception") hiringHall?.open();
    else if (id === "board_work") setView("kanban");
    else if (id === "board_spend") setView("costs");
    else if (id === "library") setView("docs");
    else if (id === "server_rack") setView("settings");
    else if (id === "meeting_table") document.querySelector<HTMLElement>("#orgchart .orgchart-toggle")?.click();
    else if (id === "elevator") document.querySelector<HTMLElement>("#building .building-toggle")?.click();
    else if (id === "arcade") withProject(openProjectTerminal);
  };
  late.seat = ({ agentId, part, ceo }) => {
    if (ceo) {
      // the CEO desk is the PM's: talk to this project's PM
      const slug = projectNow();
      if (slug) chatHandle?.selectProject(slug);
      document.querySelector<HTMLElement>("#chat-box textarea, #chat-box input")?.focus();
      return;
    }
    if (!agentId) withProject(revealProject);
    else void (part === "screen" ? revealAgentFile(agentId) : revealAgentFolder(agentId)).then(explain);
  };

  const menu = mountAgentMenu((action, a) => {
    if (action === "details") sidePanel.show(a.agentId);
    else if (action === "folder") void revealAgentFolder(a.agentId).then(explain);
    else if (action === "file") void revealAgentFile(a.agentId).then(explain);
    else if (action === "terminal") void openTerminalFor(a.agentId).then((ok) => explain({ ok, status: ok ? 200 : 0 }));
    else if (action === "resume" && a.resume) void navigator.clipboard?.writeText(a.resume).then(() => toast(t("office.toast.copied")), () => toast(a.resume!));
  });
  late.menu = (agentId, x, y) => {
    const agent = current().agents.get(agentId);
    if (!agent) return;
    // the detail often IS the tool name; say it once
    const detail = agent.statusDetail && agent.statusDetail !== agent.currentTool ? agent.statusDetail : null;
    const doing = agent.currentTool ? `${agent.currentTool}${detail ? `: ${detail}` : ""}` : detail;
    menu.open(
      { agentId, name: agent.name, doing: doing ?? null, resume: sessionActions({ agentId, sessionId: agent.sessionId, cwd: agent.cwd, harness: agent.harness, lane: agent.lane }).resume },
      x,
      y,
    );
  };

  // Approve / Deny over the waiting character (the "Needs you" queue keeps working too)
  if (approvals && office3d) {
    const cardsRoot = document.createElement("div");
    document.body.appendChild(cardsRoot);
    const office = office3d;
    mountApprovalCards(cardsRoot, {
      store: approvals,
      agentOf: (a) => {
        const agents = current().agents;
        const ag = agents.get(a.sessionId) ?? [...agents.values()].find((x) => x.sessionId === a.sessionId && !x.parentId);
        return ag ? { agentId: ag.agentId, name: ag.name } : null;
      },
      screenPos: (id) => office.screenPos(id),
      visible: () => (document.body.dataset.view ?? "office") === "office" && !replayView,
      onAnswered: (res) => {
        // 400 = someone else (Telegram, another tab) answered first: nothing to say
        if (!res.ok && res.status !== 400) toast(res.status === 403 ? t("approvalCard.refused") : t("office.toast.failed", { status: res.status || "offline" }));
      },
    });
  }

  // Drag files from Finder / Explorer onto the office → <project>/inbox/, and a PM draft about them
  if (useWs) {
    const app = document.querySelector<HTMLElement>("#app")!;
    app.dataset.dropHint = t("office.dropHint");
    const hasFiles = (ev: DragEvent): boolean => [...(ev.dataTransfer?.types ?? [])].includes("Files");
    app.addEventListener("dragover", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      app.classList.add("drop-target");
    });
    app.addEventListener("dragleave", (ev) => {
      if (!app.contains(ev.relatedTarget as Node | null)) app.classList.remove("drop-target");
    });
    app.addEventListener("drop", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      app.classList.remove("drop-target");
      const slug = projectNow();
      if (!slug) {
        toast(t("office.toast.noProject"));
        return;
      }
      const files = [...(ev.dataTransfer?.files ?? [])];
      void (async () => {
        const saved: string[] = [];
        for (const file of files) {
          const res = await uploadToInbox(slug, file).catch(() => ({ error: "unreadable" }) as const);
          if ("path" in res) saved.push(res.path);
          else toast(res.error === "too-large" ? t("office.toast.tooLarge", { name: file.name }) : t("office.toast.dropFailed", { name: file.name, error: res.error }));
        }
        if (saved.length === 0) return;
        chatHandle?.selectProject(slug);
        chatHandle?.prefill(t("drop.askPm", { paths: saved.join(", ") }));
        toast(t("office.toast.dropped", { paths: saved.join(", ") }));
      })();
    });
  }

  source.start();
}

boot();
