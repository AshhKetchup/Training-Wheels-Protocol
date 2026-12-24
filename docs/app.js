const STAGES = {
  open: {
    driver: "DRIVER: AGENT (WAITING)",
    isHuman: false,
    title: "Cell 1: Write login function",
    explanation:
      "Target file opened at line 1 and clean pre-cell snapshot (State A) recorded. Direct edit/write/patch tools are gated until you choose how to proceed.",
    actions: "Available actions: [1] Try it yourself · [2] Let agent do this",
    fileLabel: "src/auth.ts — State A (clean pre-cell)",
    code: `// Clean file before Cell 1 starts
export interface Credentials {
  email: string;
  password: string;
}`,
  },
  attempt: {
    driver: "DRIVER: YOU (NEOVIM LIVE)",
    isHuman: true,
    title: "Cell 1: Your turn in Neovim",
    explanation:
      "Agent input is paused. Write real code, partial code, or plain pseudocode directly in src/auth.ts on the right. You don't even have to :w before reviewing.",
    actions: "Available actions: [h] Hint · [p] Predict · [v] Run checks · [r] Scored feedback",
    fileLabel: "src/auth.ts — State B (learner attempt)",
    code: `export interface Credentials {
  email: string;
  password: string;
}

// pseudocode:
// check email and password are not empty
// look up user by email and verify password hash
// return session token or throw InvalidCredentials`,
  },
  review: {
    driver: "DRIVER: YOU (FEEDBACK READY)",
    isHuman: true,
    title: "Cell 1: Scored feedback — implementation unchanged",
    explanation:
      "Illustrative AI score: 58/80 (provisional; testing not assessed). Strength: clear early guard. Improve: check invalid input types. Next step: add a string type check. Your captured attempt remains unchanged; hints do not automatically reduce the score.",
    actions: "Available actions: [r] Retry · [k] Keep my implementation · [2] Show agent solution",
    fileLabel: "src/auth.ts — State B (preserved learner attempt)",
    code: `export interface Credentials {
  email: string;
  password: string;
}

// pseudocode:
// check email and password are not empty
// look up user by email and verify password hash
// return session token or throw InvalidCredentials`,
  },
  solution: {
    driver: "DRIVER: AGENT (AWAITING DECISION)",
    isHuman: false,
    title: "Cell 1: Explicitly requested agent solution",
    explanation:
      "After you explicitly request the agent solution, the agent writes visibly and explains its corrections. The earlier learner score remains unchanged: the agent solution is not graded as your work.",
    actions: "Available actions: [a] Accept · [x] Reject",
    fileLabel: "src/auth.ts — State C (agent implementation)",
    code: `export interface Credentials {
  email: string;
  password: string;
}

export async function login(
  creds: Credentials,
  verifyUser: (email: string, password: string) => Promise<string | null>,
): Promise<string> {
  const email = creds.email.trim();
  if (!email || !creds.password) {
    throw new Error("Email and password are required");
  }
  const token = await verifyUser(email, creds.password);
  if (!token) {
    throw new Error("Invalid credentials");
  }
  return token;
}`,
  },
  reject: {
    driver: "DRIVER: AGENT (ROLLED BACK)",
    isHuman: false,
    title: "Cell 1: Rolled back cleanly to State A",
    explanation:
      "All files touched by Cell 1 were restored to State A so no broken code or pseudocode stays on disk. Your State B attempt and rejection feedback remain saved in cell history for the next pass.",
    actions: "Available actions: [1] Try it yourself · [2] Let agent do this",
    fileLabel: "src/auth.ts — Restored to State A",
    code: `// Clean file before Cell 1 starts
export interface Credentials {
  email: string;
  password: string;
}`,
  },
};

function setupDemoSimulator() {
  const root = document.querySelector("[data-demo]");
  if (!root) return;

  const tabs = Array.from(root.querySelectorAll("[data-demo-stage]"));
  const driverEl = root.querySelector("[data-demo-driver]");
  const titleEl = root.querySelector("[data-demo-title]");
  const explanationEl = root.querySelector("[data-demo-explanation]");
  const actionsEl = root.querySelector("[data-demo-actions]");
  const fileEl = root.querySelector("[data-demo-file]");
  const codeEl = root.querySelector("[data-demo-code]");

  function renderStage(stageKey) {
    const stage = STAGES[stageKey];
    if (!stage) return;

    for (const tab of tabs) {
      const active = tab.getAttribute("data-demo-stage") === stageKey;
      tab.classList.toggle("is-active", active);
      tab.setAttribute("aria-selected", String(active));
    }

    if (driverEl) {
      driverEl.textContent = stage.driver;
      driverEl.classList.toggle("is-human", stage.isHuman);
    }
    if (titleEl) titleEl.textContent = stage.title;
    if (explanationEl) explanationEl.textContent = stage.explanation;
    if (actionsEl) actionsEl.textContent = stage.actions;
    if (fileEl) fileEl.textContent = stage.fileLabel;
    if (codeEl) codeEl.textContent = stage.code;
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const key = tab.getAttribute("data-demo-stage");
      if (key) renderStage(key);
    });
  }
}

function setupCopyButtons() {
  const buttons = document.querySelectorAll("[data-copy-target]");
  for (const button of buttons) {
    button.addEventListener("click", async () => {
      const targetId = button.getAttribute("data-copy-target");
      const target = targetId ? document.getElementById(targetId) : null;
      const text = target?.textContent?.trim();
      if (!text) return;

      const originalLabel = button.textContent || "Copy";
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = "Copied!";
      } catch {
        button.textContent = "Copy failed";
      }

      window.setTimeout(() => {
        button.textContent = originalLabel;
      }, 1500);
    });
  }
}

setupDemoSimulator();
setupCopyButtons();
