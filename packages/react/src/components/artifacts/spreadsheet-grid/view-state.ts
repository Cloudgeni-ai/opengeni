import type { Workbook, WorkbookChange } from "@opengeni/artifact-tool/reference";
import { useEffect, useState } from "react";
import type { OpenGeniText } from "../../../messages/runtime";
import type { WorkbookViewState } from "./axis";

export function useWorkbookViewState(workbook: Workbook): WorkbookViewState {
  const [view, setView] = useState<WorkbookViewState>(() => ({
    revision: workbook.revision,
    dimensionRevision: 0,
  }));

  useEffect(() => {
    setView((current) =>
      current.revision === workbook.revision
        ? current
        : { revision: workbook.revision, dimensionRevision: current.dimensionRevision + 1 },
    );
    return workbook.onChange((change: WorkbookChange) => {
      setView((current) => ({
        revision: change.revision,
        dimensionRevision:
          change.reason === "dimension" || change.reason === "structure"
            ? current.dimensionRevision + 1
            : current.dimensionRevision,
      }));
    });
  }, [workbook]);

  return view;
}

export function nextAvailableSheetName(t: OpenGeniText, workbook: Workbook): string {
  let index = workbook.worksheets.items.length + 1;
  while (workbook.worksheets.items.some((sheet) => sheet.name === `Sheet${index}`)) index += 1;
  return t("artifacts.spreadsheetGrid.sheetIndex", { index });
}
