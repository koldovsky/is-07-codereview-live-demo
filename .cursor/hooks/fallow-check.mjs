#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..", "..");

const DEAD_CODE_ARRAYS = [
  "unused_files",
  "unused_exports",
  "unused_types",
  "private_type_leaks",
  "unused_dependencies",
  "unused_dev_dependencies",
  "unused_optional_dependencies",
  "unused_enum_members",
  "unused_class_members",
  "unresolved_imports",
  "unlisted_dependencies",
  "duplicate_exports",
  "type_only_dependencies",
  "test_only_dependencies",
  "circular_dependencies",
  "re_export_cycles",
  "boundary_violations",
  "stale_suppressions",
  "unused_catalog_entries",
  "empty_catalog_groups",
  "unresolved_catalog_references",
  "unused_dependency_overrides",
  "misconfigured_dependency_overrides",
];

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data;
}

function respond(payload = {}) {
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}

function logSkip(reason) {
  console.error(`fallow-check: ${reason}`);
}

function resolveProjectRoot(input) {
  const roots = input.workspace_roots;
  if (Array.isArray(roots) && typeof roots[0] === "string" && roots[0]) {
    return roots[0];
  }
  return PROJECT_ROOT;
}

function isGitRepo(projectRoot) {
  const result = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  return result.status === 0 && result.stdout.trim() === "true";
}

function resolveFallowRunner(projectRoot) {
  const localEntry = join(projectRoot, "node_modules", "fallow", "bin", "fallow");
  if (existsSync(localEntry)) {
    return { command: process.execPath, args: [localEntry] };
  }

  const globalProbe = spawnSync("fallow", ["--version"], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  if (globalProbe.status === 0) {
    return { command: "fallow", args: [] };
  }

  const npxCommand = process.platform === "win32" ? "npx.cmd" : "npx";
  const npxProbe = spawnSync(
    npxCommand,
    ["--no-install", "fallow", "--version"],
    { cwd: projectRoot, encoding: "utf8", shell: process.platform === "win32" },
  );
  if (npxProbe.status === 0) {
    return { command: npxCommand, args: ["--no-install", "fallow"], shell: process.platform === "win32" };
  }

  return null;
}

function runFallowAudit(runner, projectRoot) {
  const auditArgs = [
    ...runner.args,
    "audit",
    "--format",
    "json",
    "--quiet",
    "--explain",
  ];

  return spawnSync(runner.command, auditArgs, {
    cwd: projectRoot,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    shell: runner.shell ?? false,
  });
}

function isIntroduced(issue, gate) {
  if (gate !== "new-only") {
    return true;
  }
  return issue.introduced !== false;
}

function primaryActionDescription(issue) {
  const actions = issue.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    return "";
  }

  const primary = actions.find((action) => action.type !== "suppress-line" && action.type !== "suppress-file") ?? actions[0];
  return primary.description ?? primary.type ?? "";
}

function formatDeadCodeIssue(kind, issue) {
  const path = issue.path ?? issue.file ?? "unknown";
  const line = issue.line ?? issue.line_number;
  const location = line ? `${path}:${line}` : path;
  const symbol =
    issue.export_name ??
    issue.name ??
    issue.symbol ??
    issue.dependency ??
    issue.package_name ??
    issue.member ??
    "";

  const details = [symbol, issue.message, primaryActionDescription(issue)].filter(Boolean).join(" — ");
  return `- [${kind}] ${location}${details ? `: ${details}` : ""}`;
}

function collectDeadCodeIssues(deadCode, gate) {
  if (!deadCode || typeof deadCode !== "object") {
    return [];
  }

  const findings = [];
  for (const key of DEAD_CODE_ARRAYS) {
    const items = deadCode[key];
    if (!Array.isArray(items)) {
      continue;
    }

    for (const issue of items) {
      if (!isIntroduced(issue, gate)) {
        continue;
      }
      findings.push(formatDeadCodeIssue(key.replace(/_/g, "-"), issue));
    }
  }

  return findings;
}

function collectComplexityIssues(complexity, gate) {
  const findings = complexity?.findings;
  if (!Array.isArray(findings)) {
    return [];
  }

  return findings
    .filter((issue) => isIntroduced(issue, gate))
    .map((issue) => {
      const path = issue.path ?? issue.file ?? "unknown";
      const line = issue.line ?? issue.start_line;
      const location = line ? `${path}:${line}` : path;
      const fn = issue.function ?? issue.name ?? "function";
      const metrics = [
        issue.cyclomatic != null ? `cyclomatic=${issue.cyclomatic}` : "",
        issue.cognitive != null ? `cognitive=${issue.cognitive}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const action = primaryActionDescription(issue);
      const details = [fn, metrics, action].filter(Boolean).join(" — ");
      return `- [complexity] ${location}: ${details}`;
    });
}

function collectDuplicationIssues(duplication, gate) {
  const groups = duplication?.clone_groups;
  if (!Array.isArray(groups)) {
    return [];
  }

  return groups
    .filter((group) => isIntroduced(group, gate))
    .map((group) => {
      const instances = Array.isArray(group.instances) ? group.instances : group.clones;
      const first = Array.isArray(instances) ? instances[0] : null;
      const path = first?.path ?? first?.file ?? group.path ?? "unknown";
      const line = first?.line ?? first?.start_line ?? group.line;
      const location = line ? `${path}:${line}` : path;
      const tokens = group.tokens ?? group.duplicated_tokens;
      const action = primaryActionDescription(group);
      const details = [
        group.fingerprint ? `fingerprint=${group.fingerprint}` : "",
        tokens != null ? `${tokens} tokens duplicated` : "",
        action,
      ]
        .filter(Boolean)
        .join(" — ");
      return `- [duplication] ${location}${details ? `: ${details}` : ""}`;
    });
}

function buildFollowupMessage(audit) {
  const gate = audit.attribution?.gate ?? "new-only";
  const findings = [
    ...collectDeadCodeIssues(audit.dead_code, gate),
    ...collectComplexityIssues(audit.complexity, gate),
    ...collectDuplicationIssues(audit.duplication, gate),
  ];

  const summary = audit.summary ?? {};
  const attribution = audit.attribution ?? {};
  const header = [
    "Fallow audit failed on your latest changes. Fix the introduced issues below, then finish the turn so the audit can re-run.",
    "",
    `Verdict: ${audit.verdict}`,
    `Gate: ${gate}`,
    `Changed files: ${audit.changed_files_count ?? "unknown"}`,
    `Introduced: dead_code=${attribution.dead_code_introduced ?? 0}, complexity=${attribution.complexity_introduced ?? 0}, duplication=${attribution.duplication_introduced ?? 0}`,
    `Totals: dead_code=${summary.dead_code_issues ?? 0}, complexity=${summary.complexity_findings ?? 0}, duplication=${summary.duplication_clone_groups ?? 0}`,
    "",
    "Findings:",
  ];

  if (findings.length === 0) {
    header.push("- Audit returned fail but no introduced finding details were available. Run `npx fallow audit --format json --explain` locally for the full report.");
  } else {
    header.push(...findings.slice(0, 25));
    if (findings.length > 25) {
      header.push(`- ...and ${findings.length - 25} more finding(s). Run \`npx fallow audit --format json --explain\` for the full report.`);
    }
  }

  header.push(
    "",
    "Do not introduce new dead code, unused exports, or duplication. Remove or wire up anything unused before completing.",
  );

  return header.join("\n");
}

function parseAuditOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

const rawInput = await readStdin();
let input = {};

try {
  input = rawInput ? JSON.parse(rawInput) : {};
} catch {
  logSkip("invalid stop hook input, skipping audit.");
  respond();
}

if (input.status !== "completed") {
  respond();
}

const projectRoot = resolveProjectRoot(input);

if (!isGitRepo(projectRoot)) {
  logSkip("not a git repository, skipping audit.");
  respond();
}

const runner = resolveFallowRunner(projectRoot);
if (!runner) {
  logSkip("fallow binary not found (local install, PATH, or npx), skipping audit.");
  respond();
}

const result = runFallowAudit(runner, projectRoot);
const audit = parseAuditOutput(result.stdout);

if (!audit) {
  const errLine = (result.stderr || "").split("\n").find(Boolean) ?? `exit ${result.status}`;
  logSkip(`could not parse fallow audit output (${errLine}), skipping.`);
  respond();
}

if (audit.error === true) {
  logSkip(`fallow audit runtime error (${audit.message ?? "unknown"}), skipping.`);
  respond();
}

if (audit.verdict === "fail") {
  respond({ followup_message: buildFollowupMessage(audit) });
}

respond();
