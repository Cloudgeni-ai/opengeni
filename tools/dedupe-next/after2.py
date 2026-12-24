import sys,os,re
root=sys.argv[1]
def edit(f,pairs):
  p=os.path.join(root,f); s=open(p).read()
  for a,b in pairs:
    assert a in s,(f,a[:60]); s=s.replace(a,b,1)
  open(p,'w').write(s)
p=os.path.join(root,'packages/artifact-tool/src/runtime.ts'); s=open(p).read()
i=min(x for x in (s.find('export type ArtifactRuntimeErrorCode ='),s.find('type ArtifactRuntimeErrorCode =')) if x>=0); j=s.index('export function resolveArtifactRuntimeTarget('); block=s[i:j]
s=s[:i]+s[j:]; s=s.replace('import { incompatible, invalid } from "./runtime-errors";','import { ArtifactRuntimeError, incompatible, invalid } from "./runtime-errors";',1).rstrip()+'\n\nexport { ArtifactRuntimeError };\n'+'export type { ArtifactRuntimeErrorCode } from "./runtime-errors";\n'; open(p,'w').write(s)
p=os.path.join(root,'packages/artifact-tool/src/runtime-errors.ts'); s=open(p).read(); s=s.replace('import { ArtifactRuntimeError } from "./runtime";\n\n',''); open(p,'w').write((block if block.startswith('export type') else 'export '+block)+s)

# published name that now comes from contracts
p=os.path.join(root,'packages/sdk/src/recordings.ts'); s=open(p).read(); a='export * from "./recordings/images";\n'; assert a in s; open(p,'w').write(s.replace(a,a+'export { sha256Hex } from "@opengeni/contracts/values";\n',1))

edit('apps/api/test/browser-session-routes.test.ts',[('expect(binding).toContain("sameInteractionPlacement")','expect(binding).toContain("interactionPlacementsEqual")')])
edit('apps/api/test/computer-session-routes.test.ts',[('toContain("isAbort(error)")','toContain("isAbortError(error)")')])
p=os.path.join(root,'packages/artifact-tool/src/digests.ts'); s=open(p).read(); s=s.replace('${hexDigest(data)}','${createHash("sha256").update(data).digest("hex")}'); s=s if 'node:crypto' in s else 'import { createHash } from "node:crypto";\n\n'+s; open(p,'w').write(s)
p=os.path.join(root,'packages/core/src/domain/event-triggers/gmail-events.ts'); s=open(p).read(); a='type Json = Record<string, unknown>;\n'
if len(re.findall(r'\bJson\b',s))==1 and a in s: open(p,'w').write(s.replace(a+'\n','').replace(a,''))
# the reviewed list of the API's http and mcp modules
p=os.path.join(root,'packages/observability/src/api-source-files.ts'); s=open(p).read()
if os.path.exists(os.path.join(root,'apps/api/src/http/timing-safe-text.ts')) and 'http/timing-safe-text.ts' not in s:
  a='  "apps/api/src/http/union-issues.ts",\n'; assert a in s; open(p,'w').write(s.replace(a,'  "apps/api/src/http/timing-safe-text.ts",\n'+a,1))
