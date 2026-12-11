import { t } from "../i18n";
import type { OfficeState } from "../sim/model";
import { formatSince, interventionQueue } from "../sim/selectors";
import type { ApprovalsStore } from "./approvals";
import type { PolicyAlertsStore } from "./policyAlerts"; // lane L2
import { esc as escHtml, whyText } from "./policyLabels"; // lane L2
import { radarItemHtml, type RadarStore } from "./radar"; // lane L4
import { ARM_MS } from "./approvalCards";

/**
 * "Cần can thiệp" queue — the Mission Control answer to "tôi cần can thiệp
 * ở đâu?". Lists agents in waiting_permission / error / blocked, most urgent
 * first; clicking an item pans the camera to the character and opens the
 * side panel (wired in main.ts via onSelect).
 */
export interface InterventionQueue {
  render(state: OfficeState): void;
}

interface QueueSources {
  approvals?: ApprovalsStore | undefined;
  policyAlerts?: PolicyAlertsStore | undefined;
  radar?: RadarStore | undefined;
}

/**
 * How many things wait on the human right now — the number on the nav badge and in the tab title.
 * Pass a state already run through `withoutDemo`: the labelled sample must not raise it.
 */
export function waitingCount(state: OfficeState, src: QueueSources | ApprovalsStore = {}): number {
  const s: QueueSources = "list" in src ? { approvals: src } : src;
  return (
    interventionQueue(state).length +
    (s.approvals?.list().length ?? 0) +
    (s.policyAlerts?.list().length ?? 0) +
    (s.radar?.list().length ?? 0)
  );
}

/** Auto-open the inbox once, shortly after load, when someone already waits (decision 2026-12-08). */
export const INBOX_OPEN_WINDOW_MS = 5000;
export function shouldOpenInbox(p: { homeView: string; userMoved: boolean; elapsedMs: number; waiting: number }): boolean {
  return p.homeView === "office" && !p.userMoved && p.elapsedMs <= INBOX_OPEN_WINDOW_MS && p.waiting > 0;
}

const typing = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

export function mountInterventionQueue(
  root: HTMLElement,
  onSelect: (agentId: string) => void,
  approvals?: ApprovalsStore,
  policyAlerts?: PolicyAlertsStore, // lane L2: data-rule warnings
  radar?: RadarStore, // lane L4: collision alerts, listed under the approvals
  opts: { now?: () => number } = {},
): InterventionQueue {
  const clock = opts.now ?? Date.now;
  // when each approval first showed up: a click or key inside ARM_MS is ignored (same guard as the cards)
  const born = new Map<string, number>();
  // when the rows last changed under the pointer: any answer (click or key) inside ARM_MS of it is
  // ignored, so a double-click or a held key cannot hit the command that just took the answered one's place
  let relaidAt = 0;
  let currentKeys: string[] = []; // every item in the list as of the last render
  let closedKeys: Set<string> | null = null; // the floating card was closed with exactly these items on it
  root.classList.add("queue-panel");
  root.hidden = true;
  root.tabIndex = -1; // focus parks here when the focused row disappears
  // Signature of the last-rendered list. DOM is only replaced when the list
  // itself changes — the ticking "since" counters update in place — so a
  // click can't land on a node that a timer render just detached.
  let lastSig = "";

  // delegation: the listener lives on the stable root, items come and go
  root.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement;
    // lane L2: dismiss a data-rule warning
    const dismiss = target.closest<HTMLElement>("[data-alert-dismiss]");
    if (dismiss?.dataset.alertDismiss && policyAlerts) {
      policyAlerts.dismiss(dismiss.dataset.alertDismiss);
      lastSig = "";
      return;
    }
    if (target.closest("[data-queue-close]")) {
      closedKeys = new Set(currentKeys); // stays closed until an item arrives that was not on it
      root.hidden = true;
      return;
    }
    // ✓/✗ first: a decision click must not double as a pan/select click
    const button = target.closest<HTMLElement>("[data-approval-id]");
    if (button?.dataset.approvalId && approvals) {
      answer(button.dataset.approvalId, button.dataset.decision === "allow" ? "allow" : "deny");
      return;
    }
    const item = target.closest<HTMLElement>("[data-agent-id]");
    if (item?.dataset.agentId) onSelect(item.dataset.agentId);
  });

  function answer(id: string, decision: "allow" | "deny"): void {
    if (!approvals || clock() - (born.get(id) ?? 0) < ARM_MS || clock() - relaidAt < ARM_MS) return;
    void approvals.respond(id, decision);
    lastSig = ""; // force re-render on the next tick
  }

  // J/K walk the rows, A/D answer the approval under focus. Never while typing, never with a modifier.
  document.addEventListener("keydown", (ev) => {
    if (root.hidden || ev.defaultPrevented || ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey || typing(ev.target) || typing(document.activeElement)) return;
    const key = ev.key.toLowerCase();
    const rows = [...root.querySelectorAll<HTMLElement>("li .row-main")];
    if (key === "j" || key === "k") {
      if (rows.length === 0) return;
      const at = rows.findIndex((r) => r === document.activeElement);
      const next = key === "j" ? Math.min(at + 1, rows.length - 1) : Math.max(at - 1, 0);
      rows[at < 0 ? 0 : next]!.focus();
      ev.preventDefault();
    } else if (key === "a" || key === "d") {
      const id = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("li[data-approval]")?.dataset.approval;
      if (!id || !root.contains(document.activeElement) || clock() - relaidAt < ARM_MS) return;
      answer(id, key === "a" ? "allow" : "deny");
      ev.preventDefault();
    }
  });
  return {
    render(state: OfficeState): void {
      const queue = interventionQueue(state);
      // approvals (spike R5②) render on top: the only items with a direct
      // action, and they expire on their own (daemon TTL) — list() prunes.
      const pending = approvals?.list() ?? [];
      const alerts = policyAlerts?.list() ?? []; // lane L2
      const collisions = radar?.list() ?? []; // lane L4
      // names as the office shows them (coder-01…), not the daemon's cwd-derived labels
      const nameOf = (id: string): string | undefined => state.agents.get(id)?.name;
      const collisionRows = collisions.map((c) => radarItemHtml(c, nameOf)).join("");
      for (const p of pending) if (!born.has(p.id)) born.set(p.id, clock());
      for (const id of born.keys()) if (!pending.some((p) => p.id === id)) born.delete(id);
      if (queue.length === 0 && pending.length === 0 && alerts.length === 0 && collisions.length === 0) {
        // the inbox screen IS this list: say so instead of showing a blank page
        const inbox = document.body.dataset.view === "inbox";
        root.hidden = !inbox;
        if (inbox && lastSig !== "empty") {
          lastSig = "empty";
          root.innerHTML = `<h2>${t("queue.title")}</h2><p class="queue-empty">${esc(t("queue.empty"))}</p>`;
        } else if (!inbox) lastSig = "";
        return;
      }
      const wasHidden = root.hidden;
      root.hidden = false;
      const focused = root.contains(document.activeElement) ? (document.activeElement as HTMLElement).closest<HTMLElement>("li") : null;
      const focusKey = focused?.dataset.key ?? null;
      const focusAt = focused ? [...root.querySelectorAll<HTMLElement>("li")].indexOf(focused) : -1;

      const sig =
        alerts.map((a) => a.id).join("") +
        collisionRows +
        pending.map((p) => p.id).join("") +
        queue.map((a) => `${a.agentId}\x00${a.status}`).sort().join("\x01"); // sorted: two erroring agents swapping places must not re-lay the rows // statusDetail is patched in place below: a changing detail must not re-lay the rows
      const view = document.body.dataset.view ?? "office";
      // a new request, alert or collision, or an erroring agent failing again (new statusSince), reopens the card;
      // the list only shrinking does not
      currentKeys = [
        ...alerts.map((a) => `p:${a.id}`),
        ...collisions.map((c) => `r:${c.alertId}`),
        ...pending.map((p) => `a:${p.id}`),
        ...queue.map((a) => `g:${a.agentId}:${a.status}:${a.statusSince}`),
      ];
      if (closedKeys && currentKeys.some((k) => !closedKeys!.has(k))) closedKeys = null;
      root.hidden = closedKeys !== null && view !== "inbox" && view !== "office";
      if (wasHidden && !root.hidden) relaidAt = clock(); // a card that pops back under the pointer is armed like a new one
      if (sig !== lastSig) {
        lastSig = sig;
        relaidAt = clock();
        const approvalItems = pending
          .map(
            (p) => `
            <li class="approval" data-key="a:${esc(p.id)}" data-approval="${esc(p.id)}">
              <button type="button" class="row-main" data-agent-id="${esc(p.sessionId)}">
                <span class="who">${esc(p.tool)}</span>
                <span class="what preview">${esc(p.preview)}</span>
                ${p.policy?.forced ? `<span class="why">${esc(t("queue.askedBecause", { why: whyText(p.policy.forced, p.policy.reasons) }))}</span>` : ""}
              </button>
              <span class="approve-actions">
                <button type="button" data-approval-id="${esc(p.id)}" data-decision="allow" class="allow">${esc(t("approvalCard.allow"))}</button>
                <button type="button" data-approval-id="${esc(p.id)}" data-decision="deny" class="deny">${esc(t("approvalCard.deny"))}</button>
              </span>
            </li>`,
          )
          .join("");
        // lane L2: a session of a harness/lane this project does not allow
        const alertItems = alerts
          .map(
            (a) => `
            <li class="policy-alert" data-key="p:${escHtml(a.id)}">
              <button type="button" class="row-main" data-agent-id="${escHtml(a.targetSessionId)}">
                <span class="who">⚠ ${escHtml(a.value)}</span>
                <span class="what">${escHtml(t("policy.alert.text", { value: a.value, project: a.projectName, allowed: a.allowed.join(", ") }))}</span>
              </button>
              <button type="button" data-alert-dismiss="${escHtml(a.id)}" class="dismiss" title="${escHtml(t("policy.alert.dismiss"))}" aria-label="${escHtml(t("policy.alert.dismiss"))}">✕</button>
            </li>`,
          )
          .join("");
        root.innerHTML = `
          <h2>${t("queue.title")} <span class="count">${queue.length + pending.length + alerts.length + collisions.length}</span><button type="button" class="queue-close" data-queue-close title="${esc(t("queue.close"))}" aria-label="${esc(t("queue.close"))}">✕</button></h2>
          <ul>${alertItems}${approvalItems}${collisionRows}${queue
            .map(
              (a) => `
            <li class="status-${a.status}" data-key="g:${esc(a.agentId)}">
              <button type="button" class="row-main" data-agent-id="${esc(a.agentId)}">
                <span class="who">${esc(a.name)}</span>
                <span class="since"></span>
                <span class="what">${esc(a.statusDetail ?? t(`status.${a.status}` as never))}</span>
              </button>
            </li>`,
            )
            .join("")}</ul>
          <p class="queue-hint">${esc(t("queue.keys"))}</p>
        `;
        if (focusAt >= 0) {
          const rows = [...root.querySelectorAll<HTMLElement>("li")];
          // the focused row went away: park focus on the panel, never on the neighbour that slid into its place
          const same = rows.find((r) => r.dataset.key === focusKey);
          (same?.querySelector<HTMLElement>(".row-main") ?? root).focus();
        }
      }

      const now = Date.now();
      const byId = new Map(queue.map((a) => [a.agentId, a]));
      for (const li of root.querySelectorAll<HTMLElement>("[data-agent-id]")) {
        const agent = byId.get(li.dataset.agentId!);
        const since = li.querySelector(".since");
        if (agent && since) {
          since.textContent = formatSince(agent.statusSince, now);
          const what = li.querySelector(".what");
          const detail = agent.statusDetail ?? t(`status.${agent.status}` as never);
          if (what && what.textContent !== detail) what.textContent = detail;
        }
      }
    },
  };
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
