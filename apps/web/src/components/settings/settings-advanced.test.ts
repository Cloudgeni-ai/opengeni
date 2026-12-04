import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { CodeIcon, PanelLeftIcon, SlidersHorizontalIcon } from "lucide-react";

import { foldAdvancedSettings } from "./settings-advanced";
import type { SettingsRailSection } from "./settings-sidebar";

const link = createElement("a");
const item = (id: string, icon = SlidersHorizontalIcon) => ({ id, label: id, icon, link });

const SECTIONS: SettingsRailSection[] = [
  {
    id: "workspace",
    label: "Workspace",
    groups: [
      {
        items: [
          item("workspace:general"),
          item("workspace:available"),
          item("workspace:developer", CodeIcon),
        ],
      },
      { items: [item("workspace:/workspaces/$workspaceId/secrets")] },
    ],
    searchOnly: [item("sidebar", PanelLeftIcon)],
  },
  {
    id: "organization",
    label: "Organization",
    groups: [
      { items: [item("organization:people")] },
      {
        items: [
          item("organization:billing"),
          item("organization:security"),
          item("organization:developer", CodeIcon),
        ],
      },
    ],
  },
  {
    id: "account",
    label: "You",
    groups: [{ items: [item("account:security"), item("account:mine")] }],
  },
];

const ids = (sections: SettingsRailSection[]) =>
  sections.map((section) => [
    section.id,
    section.groups.map((group) => [group.label ?? null, group.items.map((each) => each.id)]),
  ]);

describe("foldAdvancedSettings", () => {
  test("rarely used pages go under one collapsed Advanced at the end, grouped by scope", () => {
    const folded = foldAdvancedSettings(SECTIONS);
    expect(ids(folded)).toEqual([
      [
        "workspace",
        [
          [null, ["workspace:general"]],
          [null, ["workspace:/workspaces/$workspaceId/secrets"]],
        ],
      ],
      [
        "organization",
        [
          [null, ["organization:people"]],
          [null, ["organization:billing"]],
        ],
      ],
      ["account", [[null, ["account:security"]]]],
      [
        "advanced",
        [
          ["Workspace", ["workspace:available", "workspace:developer"]],
          ["Organization", ["organization:security", "organization:developer"]],
          ["You", ["account:mine"]],
        ],
      ],
    ]);
    const advanced = folded.at(-1);
    expect([advanced?.label, advanced?.collapsible]).toEqual(["Advanced", true]);
  });

  test("a rail without any Advanced entry is unchanged", () => {
    const plain = [{ ...SECTIONS[2]!, groups: [{ items: [item("account:security")] }] }];
    expect(ids(foldAdvancedSettings(plain))).toEqual(ids(plain));
  });

  test("a section emptied by Advanced stays for search only", () => {
    const folded = foldAdvancedSettings([
      { ...SECTIONS[0]!, groups: [{ items: [item("workspace:developer")] }] },
    ]);
    expect(folded[0]?.searchOnlySection).toBe(true);
    expect(folded[0]?.searchOnly?.length).toBe(1);
  });
});
