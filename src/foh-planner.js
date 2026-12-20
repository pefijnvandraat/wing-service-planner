import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT, resolveRunsDir } from "./env.js";
import { PlanningCenterClient } from "./planning-center-client.js";

const DEFAULT_NOTES_PATH = join(PROJECT_ROOT, "data", "mix-notes.json");
const EXAMPLE_NOTES_PATH = join(PROJECT_ROOT, "data", "mix-notes.example.json");

function attrs(resource) {
  return resource?.attributes || {};
}

// Planning Center marks section dividers with item_type "header" (and, for some
// account setups, "media"/"plan_note" spacers). These are structural labels, not
// FOH cues, so they are skipped when building the cue list.
const NON_CUE_ITEM_TYPES = new Set(["header"]);

function isHeaderItem(item) {
  return NON_CUE_ITEM_TYPES.has(attrs(item).item_type);
}

function buildIncludedIndex(included = []) {
  const index = new Map();
  for (const resource of included) {
    index.set(`${resource.type}:${resource.id}`, resource);
  }

  return index;
}

function relationshipIds(resource, name) {
  const data = resource.relationships?.[name]?.data;
  if (!data) {
    return [];
  }

  return Array.isArray(data) ? data : [data];
}

function getIncluded(index, ref) {
  return index.get(`${ref.type}:${ref.id}`);
}

function mergeDeep(base, override) {
  const output = { ...(base || {}) };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      output[key] = mergeDeep(output[key], value);
    } else {
      output[key] = value;
    }
  }

  return output;
}

export function loadMixNotes(path = DEFAULT_NOTES_PATH) {
  const sourcePath = existsSync(path) ? path : EXAMPLE_NOTES_PATH;
  return JSON.parse(readFileSync(sourcePath, "utf8"));
}

function cuePresetFor(item, mixNotes) {
  const itemAttrs = attrs(item);
  const base = mixNotes.defaultCue || {};
  const typeDefault = mixNotes.itemTypeDefaults?.[itemAttrs.item_type] || {};
  const titlePreset = mixNotes.titlePresets?.[itemAttrs.title] || {};
  return mergeDeep(mergeDeep(base, typeDefault), titlePreset);
}

function notesForItem(item, includedIndex) {
  return relationshipIds(item, "item_notes")
    .map((ref) => getIncluded(includedIndex, ref))
    .filter(Boolean)
    .map((note) => ({
      category: attrs(note).category_name,
      content: attrs(note).content
    }));
}

function detailForRelationship(item, includedIndex, name) {
  const [ref] = relationshipIds(item, name);
  if (!ref) {
    return null;
  }

  const resource = getIncluded(includedIndex, ref);
  return resource ? attrs(resource) : null;
}

function normalizeItem(item, includedIndex, mixNotes) {
  const itemAttrs = attrs(item);
  const preset = cuePresetFor(item, mixNotes);

  return {
    id: item.id,
    sequence: itemAttrs.sequence,
    servicePosition: itemAttrs.service_position,
    type: itemAttrs.item_type,
    title: itemAttrs.title,
    description: itemAttrs.description,
    lengthSeconds: itemAttrs.length,
    key: itemAttrs.key_name || detailForRelationship(item, includedIndex, "key")?.name || "",
    arrangement: detailForRelationship(item, includedIndex, "arrangement")?.name || "",
    planningCenterNotes: notesForItem(item, includedIndex),
    manualNotes: "",
    leadVocal: preset.leadVocal || "",
    backingVocals: preset.backingVocals || [],
    mixNotes: mergeDeep({
      volume: "",
      pan: "",
      delay: "",
      reverb: "",
      other: ""
    }, preset.mixNotes || {}),
    wingCommands: preset.wingCommands || []
  };
}

function normalizePeople(response) {
  const includedIndex = buildIncludedIndex(response.included);
  return response.data.map((planPerson) => {
    const personRef = relationshipIds(planPerson, "person")[0];
    const teamRef = relationshipIds(planPerson, "team")[0];
    const person = personRef ? getIncluded(includedIndex, personRef) : null;
    const team = teamRef ? getIncluded(includedIndex, teamRef) : null;
    const planPersonAttrs = attrs(planPerson);

    return {
      id: planPerson.id,
      name: attrs(person).full_name || planPersonAttrs.name,
      team: attrs(team).name || "",
      position: planPersonAttrs.team_position_name || "",
      status: planPersonAttrs.status || ""
    };
  });
}

export class FohPlanner {
  constructor({ planningCenterClient = new PlanningCenterClient(), mixNotesPath } = {}) {
    this.planningCenterClient = planningCenterClient;
    this.mixNotes = loadMixNotes(mixNotesPath);
  }

  async buildPlan({ serviceTypeId, planId }) {
    if (!serviceTypeId || !planId) {
      throw new Error("Both serviceTypeId and planId are required.");
    }

    const [planResponse, itemsResponse, peopleResponse] = await Promise.all([
      this.planningCenterClient.plan(serviceTypeId, planId),
      this.planningCenterClient.planItems(serviceTypeId, planId),
      this.planningCenterClient.planPeople(serviceTypeId, planId)
    ]);

    const itemIncludedIndex = buildIncludedIndex(itemsResponse.included);
    const planAttrs = attrs(planResponse.data);

    return {
      generatedAt: new Date().toISOString(),
      serviceTypeId,
      planId,
      plan: {
        title: planAttrs.title,
        dates: planAttrs.dates,
        shortDates: planAttrs.short_dates,
        seriesTitle: planAttrs.series_title,
        planningCenterUrl: planAttrs.planning_center_url,
        totalLengthSeconds: planAttrs.total_length
      },
      team: normalizePeople(peopleResponse),
      cues: itemsResponse.data
        .filter((item) => !isHeaderItem(item))
        .map((item) => normalizeItem(item, itemIncludedIndex, this.mixNotes))
    };
  }

  writeOutputs(plan, { outputDir = resolveRunsDir(), basename } = {}) {
    return writePlanOutputs(plan, { outputDir, basename });
  }
}

export function writePlanOutputs(plan, { outputDir = resolveRunsDir(), basename } = {}) {
  mkdirSync(outputDir, { recursive: true });
  const safeBase = basename || `${plan.plan.shortDates || plan.planId}-${plan.planId}`.replace(/[^\w.-]+/g, "-");
  const jsonPath = join(outputDir, `${safeBase}.json`);
  const markdownPath = join(outputDir, `${safeBase}.md`);

  writeFileSync(jsonPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  writeFileSync(markdownPath, renderMarkdown(plan), "utf8");

  return { jsonPath, markdownPath };
}

function formatSeconds(seconds) {
  if (!seconds) {
    return "";
  }

  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

function renderPlanningCenterNotes(notes) {
  if (!notes.length) {
    return "";
  }

  return notes.map((note) => `    - ${note.category || "Note"}: ${note.content || ""}`).join("\n");
}

function renderWingCommands(commands) {
  if (!commands.length) {
    return "";
  }

  return commands
    .map((command) => `    - ${command.label || command.address}: ${command.address} ${(command.args || []).join(" ")}`)
    .join("\n");
}

export function renderMarkdown(plan) {
  const teamRows = plan.team
    .map((person) => `| ${person.name || ""} | ${person.team || ""} | ${person.position || ""} | ${person.status || ""} |`)
    .join("\n");

  const cueSections = plan.cues
    .map((cue, index) => {
      const planningCenterNotes = renderPlanningCenterNotes(cue.planningCenterNotes);
      const wingCommands = renderWingCommands(cue.wingCommands);

      return `## ${index + 1}. ${cue.title || "(untitled)"}

| Field | Value |
|---|---|
| Type | ${cue.type || ""} |
| Length | ${formatSeconds(cue.lengthSeconds)} |
| Key | ${cue.key || ""} |
| Arrangement | ${cue.arrangement || ""} |
| Lead vocal | ${cue.leadVocal || ""} |
| Backing vocals | ${(cue.backingVocals || []).join(", ")} |

### FOH notes

| Area | Change |
|---|---|
| Volume | ${cue.mixNotes.volume || ""} |
| Pan | ${cue.mixNotes.pan || ""} |
| Delay | ${cue.mixNotes.delay || ""} |
| Reverb | ${cue.mixNotes.reverb || ""} |
| Other | ${cue.mixNotes.other || ""} |
| Manual notes | ${cue.manualNotes || ""} |

${planningCenterNotes ? `### Planning Center notes\n\n${planningCenterNotes}\n` : ""}${wingCommands ? `### WING OSC commands\n\n${wingCommands}\n` : ""}`;
    })
    .join("\n");

  return `# FOH plan: ${plan.plan.title || plan.plan.shortDates || plan.planId}

| Field | Value |
|---|---|
| Date | ${plan.plan.dates || plan.plan.shortDates || ""} |
| Series | ${plan.plan.seriesTitle || ""} |
| Planning Center | ${plan.plan.planningCenterUrl || ""} |

## Team

| Name | Team | Position | Status |
|---|---|---|---|
${teamRows}

${cueSections}
`;
}
