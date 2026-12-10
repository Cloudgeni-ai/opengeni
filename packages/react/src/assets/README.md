# Service marks

These provider-owned marks identify the connected service; they do not imply endorsement.

- `gmail.png`: existing Gmail service mark (the 256 px frame of the former `gmail.ico`, at 128 px).
- `google-calendar.svg`: Google's Calendar product mark,
  https://www.gstatic.com/images/branding/productlogos/calendar_2020q4/v13/192px.svg
  (retrieved 2026-11-09, unmodified).
- `google-drive.svg`: Google's Drive product mark,
  https://www.gstatic.com/images/branding/productlogos/drive_2020q4/v10/192px.svg
  (retrieved 2026-11-09, unmodified).
- `google-chrome.svg`: Google's Chrome product mark,
  https://www.gstatic.com/images/branding/productlogos/chrome/v7/192px.svg
  (retrieved 2026-11-26, unmodified).
- `outlook.png`: https://outlook.live.com/favicon.ico (retrieved 2026-09-20; its 32 px frame as PNG).
- `microsoft-teams.svg`, `onedrive.svg`, `sharepoint.svg`: byte-identical copies of the
  Microsoft product marks the console already bundles in
  `apps/web/src/assets/integration-logos/` (originally
  `https://res-1.cdn.office.net/files/fabric-cdn-prod_20230815.002/assets/brand-icons/product/svg/<product>_48x1.svg`).

- `dynamics-365.svg`: Microsoft's Dynamics 365 product mark, the icon part of
  https://commons.wikimedia.org/wiki/File:Microsoft_Dynamics_365_Logo_(2021%E2%80%93present).svg
  (retrieved 2026-11-11; the wordmark groups removed and the view box squared).

Every reviewed Microsoft integration definition needs a mark here, or its chat setup card falls back
to a letter monogram.

The Google services keep `logoSourceUrl: null` in `data/catalog/curated.json`, so the catalog import
vendors nothing for them; `capabilityLogoFallback` shows these bundled marks for their MCP URLs.
`scripts/catalog-logo-coverage.test.ts` fails when a reviewed or built-in connector resolves no logo.

The React package ships these marks as data URLs (`../service-marks.ts`, kept identical to these
files by `test/service-marks.test.ts`), so embedding hosts and the native app show them without
matching public paths or third-party image requests.
