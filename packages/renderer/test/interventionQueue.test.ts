// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLang } from "../src/i18n";
import { INITIAL_STATE, type AgentModel, type OfficeState } from "../src/sim/model";
import { DEMO_SESSION, withoutDemo } from "../src/ui/firstRun";
import { ARM_MS } from "../src/ui/approvalCards";
import type { ApprovalsStore, PendingApproval } from "../src/ui/approvals";
import { mountInterventionQueue, shouldOpenInbox, waitingCount } from "../src/ui/interventionQueue";
import { mountNavbar } from "../src/ui/navbar";

const agent = (id: string, sessionId: string, status = "waiting_permission"): AgentModel =>
  ({ agentId: id, sessionId, name: id, status, statusSince: 1, statusDetail: null, despawnedAt: null } as unknown as AgentModel);
const stateOf = (...a: AgentModel[]): OfficeState => ({ ...INITIAL_STATE, agents: new Map(a.map((x) => [x.agentId, x])) });

const pending = (id = "ap-1", sessionId = "s-1"): PendingApproval => ({ id, sessionId, tool: "Bash", preview: "npm install", expiresAt: Date.now() + 60_000 });

function fakeStore(items: PendingApproval[]) {
  const respond = vi.fn(async (id: string) => {
    const i = items.findIndex((x) => x.id === id);
    if (i >= 0) items.splice(i, 1);
    return { ok: true, status: 200 };
  });
  return { respond, list: () => items.slice() } as unknown as ApprovalsStore & { respond: typeof respond };
}

// vitest blanks CSS imports (?raw too), so read the stylesheet from disk; run vitest from packages/renderer
const fs: { readFileSync(p: string, enc: string): string } = await import(/* @vite-ignore */ "node:" + "fs");
const styleCss = fs.readFileSync("src/style.css", "utf8");

const VIEWS = ["inbox", "office", "projects", "kanban", "docs", "log", "costs", "settings"];

describe("waitingCount", () => {
  it("counts agents waiting plus pending approvals, and ignores the labelled sample", () => {
    const live = stateOf(agent("a", "real-1"), agent("b", "real-2", "working"));
    const sample = stateOf(agent("a", "real-1"), agent("d", DEMO_SESSION));
    expect(waitingCount(withoutDemo(live))).toBe(1);
    expect(waitingCount(withoutDemo(sample))).toBe(1); // sample agent d must not raise the badge
    expect(waitingCount(withoutDemo(stateOf(agent("d", DEMO_SESSION))))).toBe(0);
    expect(waitingCount(live, fakeStore([pending()]))).toBe(2);
  });
});

describe("shouldOpenInbox", () => {
  const base = { homeView: "office", userMoved: false, elapsedMs: 1000, waiting: 1 };
  it("opens the inbox when someone waits and the user has not navigated", () => {
    expect(shouldOpenInbox(base)).toBe(true);
  });
  it("keeps the old behaviour when nobody waits, the user moved, the window passed, or home is not the office", () => {
    expect(shouldOpenInbox({ ...base, waiting: 0 })).toBe(false);
    expect(shouldOpenInbox({ ...base, userMoved: true })).toBe(false);
    expect(shouldOpenInbox({ ...base, elapsedMs: 60_000 })).toBe(false);
    expect(shouldOpenInbox({ ...base, homeView: "docs" })).toBe(false);
  });
});

describe("queue on every nav screen", () => {
  let root: HTMLElement;
  let clock: number;
  beforeEach(() => {
    setLang("en");
    document.body.innerHTML = '<div id="q"></div>';
    root = document.getElementById("q")!;
    clock = 10_000;
  });
  afterEach(() => {
    delete document.body.dataset.view;
  });

  it.each(VIEWS)("shows the waiting agent and answers Allow on the %s screen", (view) => {
    document.body.dataset.view = view;
    const store = fakeStore([pending()]);
    const q = mountInterventionQueue(root, () => {}, store, undefined, undefined, { now: () => clock });
    const state = stateOf(agent("coder-01", "s-1"));
    q.render(state);
    expect(root.hidden).toBe(false);
    clock += ARM_MS + 1;
    root.querySelector<HTMLElement>('[data-decision="allow"]')!.click();
    expect(store.respond).toHaveBeenCalledWith("ap-1", "allow");
  });

  it("the stylesheet no longer hides the queue outside the office", () => {
    const css = styleCss;
    const hide = css.match(/body:not\(\[data-view="office"\]\)[^{]*\{\s*display:\s*none;?\s*\}/g)!.join("\n");
    expect(hide).not.toContain("#queue-panel");
  });

  it("the inbox screen explains itself when nobody waits", () => {
    document.body.dataset.view = "inbox";
    const q = mountInterventionQueue(root, () => {}, fakeStore([]), undefined, undefined, { now: () => clock });
    q.render(INITIAL_STATE);
    expect(root.hidden).toBe(false);
    expect(root.textContent).toContain("Nobody is waiting");
  });

  it("ignores a click inside the arm window (the card that just popped up under the pointer)", () => {
    const store = fakeStore([pending()]);
    const q = mountInterventionQueue(root, () => {}, store, undefined, undefined, { now: () => clock });
    q.render(stateOf(agent("coder-01", "s-1")));
    clock += ARM_MS - 50;
    root.querySelector<HTMLElement>('[data-decision="deny"]')!.click();
    expect(store.respond).not.toHaveBeenCalled();
    clock += 100;
    root.querySelector<HTMLElement>('[data-decision="deny"]')!.click();
    expect(store.respond).toHaveBeenCalledWith("ap-1", "deny");
  });

  it("answers in the active language, not hard-coded Allow/Deny", () => {
    setLang("vi");
    const q = mountInterventionQueue(root, () => {}, fakeStore([pending()]), undefined, undefined, { now: () => clock });
    q.render(stateOf(agent("coder-01", "s-1")));
    expect(root.querySelector(".allow")!.textContent).toContain("Cho phép");
    expect(root.querySelector(".deny")!.textContent).toContain("Từ chối");
    setLang("en");
  });
});

describe("keyboard and touch", () => {
  let root: HTMLElement;
  let clock: number;
  const press = (key: string, target: EventTarget = document.body, extra: KeyboardEventInit = {}) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...extra }));
  const setup = (items: PendingApproval[]) => {
    const store = fakeStore(items);
    const picked: string[] = [];
    const q = mountInterventionQueue(root, (id) => picked.push(id), store, undefined, undefined, { now: () => clock });
    q.render(stateOf(agent("coder-01", "s-1"), agent("coder-02", "s-2")));
    return { store, picked, q };
  };
  beforeEach(() => {
    setLang("en");
    document.body.innerHTML = '<div id="q"></div><input id="typing" />';
    root = document.getElementById("q")!;
    clock = 10_000;
  });

  it("rows are real buttons that select the agent", () => {
    const { picked } = setup([pending("ap-1", "s-1")]);
    const rows = root.querySelectorAll<HTMLElement>("li button[data-agent-id]");
    expect(rows.length).toBe(3); // the approval, then the two waiting agents
    rows[2]!.click();
    expect(picked).toEqual(["coder-02"]);
  });

  it("J/K move focus between rows, A/D answer the focused approval", () => {
    const { store, q } = setup([pending("ap-1", "s-1"), pending("ap-2", "s-2")]);
    const state = stateOf(agent("coder-01", "s-1"), agent("coder-02", "s-2"));
    const rows = () => [...root.querySelectorAll<HTMLElement>("li button[data-agent-id]")];
    press("j");
    expect(document.activeElement).toBe(rows()[0]);
    press("j");
    expect(document.activeElement).toBe(rows()[1]);
    press("k");
    expect(document.activeElement).toBe(rows()[0]);
    clock += ARM_MS + 1;
    press("a");
    expect(store.respond).toHaveBeenCalledWith("ap-1", "allow");
    q.render(state); // the answered row is gone: focus parks on the panel, not on the neighbour
    expect(document.activeElement).toBe(root);
    clock += ARM_MS + 1;
    press("d");
    expect(store.respond).toHaveBeenCalledTimes(1);
    press("j");
    press("d", document.body, { repeat: true }); // a held key never answers
    expect(store.respond).toHaveBeenCalledTimes(1);
    press("d");
    expect(store.respond).toHaveBeenCalledWith("ap-2", "deny");
  });

  it("a click right after the rows changed cannot hit the command that slid into place", () => {
    const { store, q } = setup([pending("ap-1", "s-1"), pending("ap-2", "s-2")]);
    const state = stateOf(agent("coder-01", "s-1"), agent("coder-02", "s-2"));
    clock += ARM_MS + 1;
    root.querySelector<HTMLElement>('[data-approval-id="ap-1"][data-decision="allow"]')!.click();
    q.render(state); // ap-2 is now where ap-1's buttons were
    root.querySelector<HTMLElement>('[data-approval-id="ap-2"][data-decision="allow"]')!.click();
    expect(store.respond).toHaveBeenCalledTimes(1);
    clock += ARM_MS + 1;
    root.querySelector<HTMLElement>('[data-approval-id="ap-2"][data-decision="allow"]')!.click();
    expect(store.respond).toHaveBeenCalledTimes(2);
  });

  it("D denies, and shortcuts respect the arm window", () => {
    const { store } = setup([pending("ap-1", "s-1")]);
    press("j");
    clock += ARM_MS - 100;
    press("d");
    expect(store.respond).not.toHaveBeenCalled();
    clock += 200;
    press("d");
    expect(store.respond).toHaveBeenCalledWith("ap-1", "deny");
  });

  it("does nothing while typing in a field, or with a modifier held", () => {
    const { store } = setup([pending("ap-1", "s-1")]);
    clock += ARM_MS + 1;
    const input = document.getElementById("typing") as HTMLInputElement;
    input.focus();
    press("j", input);
    press("a", input);
    expect(document.activeElement).toBe(input);
    press("j", document.body, { metaKey: true });
    press("a", document.body, { ctrlKey: true });
    expect(store.respond).not.toHaveBeenCalled();
  });

  it("a detail that changes every tick does not re-lay the rows, so ✓/✗ and A/D keep working", () => {
    const store = fakeStore([pending("ap-1", "s-1")]);
    const q = mountInterventionQueue(root, () => {}, store, undefined, undefined, { now: () => clock });
    const withDetail = (d: string) => {
      const a = agent("coder-02", "s-2", "error");
      return stateOf({ ...a, statusDetail: d } as AgentModel);
    };
    q.render(withDetail("tool 0"));
    clock += ARM_MS + 1;
    const allowBtn = root.querySelector<HTMLElement>('[data-decision="allow"]')!;
    for (let i = 1; i <= 5; i++) {
      clock += 300;
      q.render(withDetail(`tool ${i}`)); // same agent, new detail each tick
      expect(root.querySelector('[data-decision="allow"]')).toBe(allowBtn); // DOM untouched
      expect(root.querySelector(".status-error .what")!.textContent).toBe(`tool ${i}`); // but the text is current
    }
    press("j");
    press("a");
    expect(store.respond).toHaveBeenCalledWith("ap-1", "allow");
  });

  it("two erroring agents swapping order do not re-lay the rows", () => {
    const store = fakeStore([pending("ap-1", "s-1")]);
    const q = mountInterventionQueue(root, () => {}, store, undefined, undefined, { now: () => clock });
    const two = (a: number, b: number) =>
      stateOf({ ...agent("coder-01", "s-1", "error"), statusSince: a } as AgentModel, { ...agent("coder-02", "s-2", "error"), statusSince: b } as AgentModel);
    q.render(two(1, 2));
    clock += ARM_MS + 1;
    const allowBtn = root.querySelector<HTMLElement>('[data-decision="allow"]')!;
    q.render(two(5, 2)); // coder-01 failed again: it now sorts after coder-02
    expect(root.querySelector('[data-decision="allow"]')).toBe(allowBtn);
    allowBtn.click();
    expect(store.respond).toHaveBeenCalledWith("ap-1", "allow");
  });

  it("J/K leave a focused text field alone, and the floating card can be closed until something new arrives", () => {
    const store = fakeStore([pending("ap-1", "s-1")]);
    const q = mountInterventionQueue(root, () => {}, store, undefined, undefined, { now: () => clock });
    document.body.dataset.view = "kanban";
    q.render(stateOf());
    const input = document.getElementById("typing") as HTMLInputElement;
    input.focus();
    press("j"); // target is body but the field has focus
    expect(document.activeElement).toBe(input);
    root.querySelector<HTMLElement>("[data-queue-close]")!.click(); // even right after an answer forced a re-lay
    expect(root.hidden).toBe(true);
    q.render(stateOf()); // same list: stays closed
    expect(root.hidden).toBe(true);
    (store as unknown as { list: () => PendingApproval[] }).list = () => [pending("ap-1", "s-1"), pending("ap-9", "s-9")]; // something new
    q.render(stateOf());
    expect(root.hidden).toBe(false);
    delete document.body.dataset.view;
  });

  it("the close button stays in view while the floating card scrolls (sticky title row)", () => {
    expect(styleCss).toMatch(/\.queue-panel h2 \{[^}]*position:\s*sticky/);
  });

  it("a closed card stays closed when the list only shrinks, reopens for a new item or a repeated error", () => {
    document.body.dataset.view = "kanban";
    const store = fakeStore([pending("ap-1", "s-1"), pending("ap-2", "s-2")]);
    const q = mountInterventionQueue(root, () => {}, store, undefined, undefined, { now: () => clock });
    const err = (since: number) => stateOf({ ...agent("coder-09", "s-9", "error"), statusSince: since } as AgentModel);
    q.render(err(1));
    root.querySelector<HTMLElement>("[data-queue-close]")!.click();
    expect(root.hidden).toBe(true);
    (store as unknown as { list: () => PendingApproval[] }).list = () => [pending("ap-1", "s-1")]; // ap-2 expired
    q.render(err(1));
    expect(root.hidden).toBe(true); // only shrank
    q.render(err(7)); // the same agent failed again
    expect(root.hidden).toBe(false);
    delete document.body.dataset.view;
  });

  it("a closed card that reopens is armed: a click right under the pointer is ignored", () => {
    document.body.dataset.view = "kanban";
    const store = fakeStore([pending("ap-1", "s-1")]);
    const q = mountInterventionQueue(root, () => {}, store, undefined, undefined, { now: () => clock });
    const err = (since: number) => stateOf({ ...agent("coder-09", "s-9", "error"), statusSince: since } as AgentModel);
    q.render(err(1));
    clock += ARM_MS + 1;
    root.querySelector<HTMLElement>("[data-queue-close]")!.click();
    q.render(err(7)); // the same agent failed again: the card pops back, the list itself did not change
    expect(root.hidden).toBe(false);
    root.querySelector<HTMLElement>('[data-decision="allow"]')!.click();
    expect(store.respond).not.toHaveBeenCalled();
    clock += ARM_MS + 1;
    root.querySelector<HTMLElement>('[data-decision="allow"]')!.click();
    expect(store.respond).toHaveBeenCalledWith("ap-1", "allow");
    delete document.body.dataset.view;
  });

  it("touch targets are at least 44px on a phone", () => {
    const css = styleCss;
    const phone = css.slice(css.indexOf("@media (max-width: 760px)"));
    expect(phone).toMatch(/\.queue-panel[^{]*button[^{]*\{[^}]*min-height:\s*44px/);
  });
});

describe("navbar badge", () => {
  it("shows a count on the item and clears it at zero", () => {
    document.body.innerHTML = '<div id="nav"></div>';
    const nav = mountNavbar(document.getElementById("nav")!, {
      items: [{ key: "inbox", label: "Inbox", icon: "!" }, { key: "office", label: "Office", icon: "o" }],
      onSelect: () => {},
    });
    nav.setBadge("inbox", 3);
    expect(document.querySelector('[data-nav="inbox"] .nav-badge')!.textContent).toBe("3");
    nav.setBadge("inbox", 0);
    expect(document.querySelector('[data-nav="inbox"] .nav-badge')).toBeNull();
  });
});
