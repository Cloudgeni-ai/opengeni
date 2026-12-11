// Console agent files: the YAML an agent exports to and reads from. The YAML
// parser is about 100 KB, so this module stays out of `organization-agents.ts`,
// which the Console shell loads on every page; callers import it on demand
// (see `loadOrgAgentFiles`).
import {
  ORG_AGENT_FILE_JSON_SCHEMA_URL,
  OrgAgentDefinition,
  OrgAgentFile,
  orgAgentDefinitionToFile,
  orgAgentFileToDefinition,
  type OrgAgentDefinitionInput,
} from "@opengeni/contracts/organization-agents";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

/** The agent file (`agents/<key>.yaml`) for a definition. */
export function orgAgentYaml(key: string, definition: OrgAgentDefinitionInput): string {
  const file = orgAgentDefinitionToFile(key, OrgAgentDefinition.parse(definition));
  return stringifyYaml(file, { lineWidth: 0 });
}

/** Reads an agent file back (instructions inline): the inverse of {@link orgAgentYaml}. */
export function parseOrgAgentYaml(text: string) {
  return orgAgentFileToDefinition(OrgAgentFile.parse(parseYaml(text)));
}

/** Instructions longer than this, or with several lines, go to `<key>.md` (as the CLI's export). */
const INLINE_INSTRUCTIONS_MAX = 200;

/**
 * The files `opengeni agents export <key> --out <dir>` writes: `<key>.yaml`
 * with the schema header and, for long or multi-line instructions,
 * `<key>.md` that the YAML names.
 */
export function orgAgentExportFiles(
  key: string,
  definition: OrgAgentDefinitionInput,
): { name: string; text: string; type: string }[] {
  const file = orgAgentDefinitionToFile(key, OrgAgentDefinition.parse(definition)) as Record<
    string,
    unknown
  >;
  const instructions = file["instructions"];
  let markdown: string | null = null;
  if (
    typeof instructions === "string" &&
    (instructions.includes("\n") || instructions.length > INLINE_INSTRUCTIONS_MAX)
  ) {
    markdown = instructions.endsWith("\n") ? instructions : `${instructions}\n`;
    file["instructions"] = `./${key}.md`;
  }
  const yaml = `# yaml-language-server: $schema=${ORG_AGENT_FILE_JSON_SCHEMA_URL}\n${stringifyYaml(file, { lineWidth: 0 })}`;
  return [
    { name: `${key}.yaml`, text: yaml, type: "application/yaml" },
    ...(markdown === null ? [] : [{ name: `${key}.md`, text: markdown, type: "text/markdown" }]),
  ];
}

/** Starts the download of `<key>.yaml` (and `<key>.md` for long instructions). */
export function downloadOrgAgentFiles(key: string, definition: OrgAgentDefinitionInput): string[] {
  const files = orgAgentExportFiles(key, definition);
  for (const file of files) {
    const url = URL.createObjectURL(new Blob([file.text], { type: file.type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return files.map((file) => file.name);
}
